const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path');
const { pathToFileURL } = require('node:url');
const { fixture, answer, vscode } = require('./fixture');

test('文本、属性和树冲突按元数据识别，手工合并保留正文', async (t) => {
  const { wc, peer, file, write, svn, run, service } = fixture(t);
  write('a.txt', 'local');
  write('cost.txt', 'local');
  write('cost.txt.mine', '同名业务文件');
  svn('propset', 'color', 'red', 'b.txt');
  fs.writeFileSync(path.join(peer, 'a.txt'), 'remote');
  run('svn', 'propset', 'color', 'blue', path.join(peer, 'b.txt'));
  run('svn', 'delete', path.join(peer, 'cost.txt'));
  run('svn', 'commit', peer, '-m', '冲突');
  assert.equal((await service.update(wc)).status, 'conflict');
  const conflicts = await service.operations.scanConflicts(wc);
  assert.deepEqual(conflicts.map((e) => e.conflictType).sort(), ['property', 'text', 'tree']);
  assert.deepEqual(
    (await service.status(wc)).filter((e) => e.type === 'unversioned').map((e) => e.displayName),
    ['cost.txt.mine']
  );
  await assert.rejects(service.operations.resolveConflict(file('a.txt'), 'working'), /冲突标记/);
  write('a.txt', '合并正文');
  await service.operations.resolveConflict(file('a.txt'), 'working');
  assert.equal(fs.readFileSync(file('a.txt'), 'utf8'), '合并正文');
  assert.equal(await service.getFileStatus(file('a.txt')), '已修改');
  const controller = new AbortController();
  const result = await service.operations.resolveConflicts(
    [file('b.txt'), file('cost.txt')],
    'mine',
    () => controller.abort(),
    controller.signal
  );
  assert.deepEqual(
    result.items.map((i) => i.status),
    ['failed', 'skipped']
  );
  assert.deepEqual([result.succeeded, result.failures.length, result.skipped], [0, 1, 1]);
  assert.equal((await service.operations.scanConflicts(wc)).length, 2);
});
test('检出前和进程运行中取消均等待退出，完成后不再写入', async (t) => {
  const { base, repo, service, write, svn } = fixture(t);
  const url = pathToFileURL(repo).href,
    dest = path.join(base, 'copy');
  const controller = new AbortController();
  controller.abort();
  assert.equal(
    (await service.operations.checkout(url, dest, undefined, undefined, undefined, controller.signal)).cancelled,
    true
  );
  assert.ok(!fs.existsSync(dest));
  for (let i = 0; i < 250; i++) write('batch/' + i + '.txt', 'content ' + i);
  svn('add', 'batch');
  svn('commit', '-m', '大量文件');
  const stop = new AbortController();
  const result = await service.operations.checkout(
    url,
    dest,
    undefined,
    undefined,
    () => stop.abort(),
    stop.signal
  );
  assert.equal(result.cancelled, true);
  const count = () =>
    fs.existsSync(path.join(dest, 'batch')) ? fs.readdirSync(path.join(dest, 'batch')).length : 0;
  const atStop = count();
  assert.ok(atStop < 250);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(count(), atStop);
  assert.ok((await service.operations.testConnection(url)).success);
  assert.ok((await service.operations.checkout(url, path.join(base, 'fresh'))).success);
});
test('锁备注按 XML 解码，工作副本令牌识别当前锁', async (t) => {
  const { file, service } = fixture(t);
  const target = file('hello@2.txt');
  await service.lockFile(target, 'a&b');
  const lock = await service.getLockInfo(target);
  assert.equal(lock.comment, 'a&b');
  assert.equal(lock.isCurrentUser, true);
  await service.unlockFile(target);
  assert.equal((await service.getLockInfo(target)).locked, false);
});
test('保存失败时终止更新，执行期间的新输入保留在编辑器中', async (t) => {
  const { file, service, peer, run } = fixture(t);
  const target = file('a.txt');
  fs.writeFileSync(path.join(peer, 'a.txt'), 'remote');
  run('svn', 'commit', peer, '-m', '更新');
  const doc = { isDirty: true, uri: vscode.Uri.file(target), save: async () => false };
  vscode.workspace.textDocuments = [doc];
  answer('保存后继续');
  assert.equal((await service.update(target)).status, 'cancelled');
  assert.equal(fs.readFileSync(target, 'utf8'), 'base');
  doc.save = async () => {
    doc.isDirty = false;
    return true;
  };
  const original = service.executeSvnCommand.bind(service);
  service.executeSvnCommand = async (args, ...rest) => {
    if (args[0] === 'update') {
      doc.isDirty = true;
      doc.text = '新输入';
    }
    return original(args, ...rest);
  };
  assert.equal((await service.update(target)).status, 'updated');
  assert.equal(doc.text, '新输入');
  assert.equal(fs.readFileSync(target, 'utf8'), 'remote');
});
test('同一工作副本的写操作串行，失败后仍可继续', async (t) => {
  const { file, service, wc } = fixture(t);
  let peak = 0,
    active = 0;
  const run = (target, fail) =>
    service.write(target, async () => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 30));
      active--;
      if (fail) throw Error('测试失败');
      return true;
    });
  const values = await Promise.allSettled([run(file('a.txt'), true), run(wc, false), run(file('b.txt'), false)]);
  assert.equal(peak, 1);
  assert.equal(values.filter((v) => v.status === 'fulfilled').length, 2);
  assert.equal((await service.update(file('note.log'))).status, 'skipped');
});

test('工作区更新可取消、指定当前根目录和选择全部根目录', async (t) => {
  const { wc, peer, run, repo, base } = fixture(t);
  const { activate } = require('./fixture');
  const second = path.join(base, '另一工作区');
  run('svn', 'checkout', pathToFileURL(repo).href, second);
  fs.writeFileSync(path.join(peer, 'a.txt'), '远端更新');
  run('svn', 'commit', peer, '-m', '更新');
  const commands = {},
    folders = [wc, second].map((name) => ({ uri: vscode.Uri.file(name), name: path.basename(name) }));
  vscode.workspace.workspaceFolders = folders;
  vscode.workspace.getWorkspaceFolder = () => folders[1];
  vscode.window.activeTextEditor = { document: { uri: vscode.Uri.file(path.join(second, 'a.txt')) } };
  vscode.workspace.registerTextDocumentContentProvider = () => {};
  vscode.workspace.onDidCloseTextDocument = () => {};
  vscode.commands.registerCommand = (name, fn) => {
    commands[name] = fn;
  };
  vscode.Uri.joinPath = (root, p) => vscode.Uri.file(path.join(root.fsPath, p));
  vscode.window.createWebviewPanel = () => ({
    onDidDispose() {},
    reveal() {},
    webview: { onDidReceiveMessage() {} }
  });
  activate({ subscriptions: [], extensionUri: vscode.Uri.file(path.resolve('.')) });
  const update = commands['vscode-svn.updateWorkspace'];
  const values = () => folders.map((f) => fs.readFileSync(path.join(f.uri.fsPath, 'a.txt'), 'utf8'));
  vscode.window.showQuickPick = async () => undefined;
  await update();
  assert.deepEqual(values(), ['base', 'base']);
  vscode.window.showQuickPick = async (items) => items.find((i) => i.label.startsWith('当前目录'));
  await update();
  assert.deepEqual(values(), ['base', '远端更新']);
  vscode.window.showQuickPick = async (items) => items.find((i) => i.label === '全部工作区目录');
  await update();
  assert.deepEqual(values(), ['远端更新', '远端更新']);
});

test('仅恢复、删除和变更分组选中的路径，GBK 更新保留原始字节', async (t) => {
  const { wc, write, file, service, peer, run } = fixture(t);
  const iconv = require('iconv-lite');
  write('cost$2.txt', '修改');
  write('cost.txt', '不应改变');
  await service.setChangelist([file('cost$2.txt')], '业务组');
  assert.equal((await service.status(wc)).find((e) => e.changelist === '业务组').path, file('cost$2.txt'));
  await service.removeFromChangelist([file('cost$2.txt')]);
  assert.ok(!(await service.status(wc)).some((f) => f.changelist));
  await service.revertFiles([file('cost$2.txt')]);
  assert.equal(fs.readFileSync(file('cost$2.txt'), 'utf8'), 'base');
  await service.removeFiles([file('hello@2.txt')]);
  assert.equal(await service.getFileStatus(file('hello@2.txt')), '已删除');
  assert.equal(fs.readFileSync(file('cost.txt'), 'utf8'), '不应改变');
  const data = iconv.encode('服务端中文', 'gbk');
  fs.writeFileSync(path.join(peer, 'a.txt'), data);
  run('svn', 'commit', peer, '-m', '编码测试');
  assert.equal((await service.update(file('a.txt'))).status, 'updated');
  assert.deepEqual(fs.readFileSync(file('a.txt')), data);
});
