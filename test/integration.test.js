const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const iconv = require('iconv-lite');
const {
  fixture,
  activate,
  SvnDiffProvider,
  registerDiffDocuments,
  vscode,
  answer,
  messages
} = require('./fixture');

function commandsFor(base) {
  const values = new Map();
  const commands = {};
  const ctx = {
    subscriptions: [],
    extensionUri: vscode.Uri.file(path.resolve('.')),
    globalStorageUri: vscode.Uri.file(path.join(base, 'storage')),
    globalState: {
      get: (key, fallback) => values.get(key) ?? fallback,
      update: async (key, value) => values.set(key, value)
    }
  };
  vscode.workspace.registerTextDocumentContentProvider = () => {};
  vscode.workspace.onDidCloseTextDocument = () => {};
  vscode.workspace.getWorkspaceFolder = () => undefined;
  vscode.commands.registerCommand = (name, fn) => {
    commands[name] = fn;
  };
  vscode.commands.executeCommand = (name, ...args) => commands[name](...args);
  vscode.workspace.workspaceFolders = [{ uri: vscode.Uri.file(base) }];
  activate(ctx);
  return commands;
}

test('父目录选择工作副本，重复搜索结果去重，取消选择不打开面板', async (t) => {
  const { base, wc, peer } = fixture(t);
  const commands = commandsFor(base);
  const db = (dir) => vscode.Uri.file(path.join(dir, '.svn', 'wc.db'));
  vscode.workspace.findFiles = async () => [db(wc), db(peer), db(peer)];
  let paths;
  vscode.window.showQuickPick = async (options) => {
    paths = options.map((option) => option.description).filter(Boolean);
    return undefined;
  };
  let opened = 0;
  vscode.window.createWebviewPanel = () => {
    opened++;
  };
  assert.ok(commands['vscode-svn.openChanges']);
  await commands['vscode-svn.openChanges'](vscode.Uri.file(base));
  assert.deepEqual(messages, []);
  assert.deepEqual(paths.sort(), [wc, peer].sort());
  assert.equal(opened, 0);
});

test('命令面板取消停止托管不改状态，明确确认后保留文件和待提交的删除', async (t) => {
  const { base, wc, file, svn, head } = fixture(t);
  const commands = commandsFor(base);
  const target = vscode.Uri.file(file('a.txt'));
  const untrack = commands['vscode-svn.untrack'];
  assert.ok(untrack);
  await untrack(target);
  assert.equal(svn('status'), '');
  answer('停止版本控制并保留本地文件');
  await untrack(target);
  assert.equal(head(), 1);
  assert.equal(fs.readFileSync(target.fsPath, 'utf8'), 'base');
  assert.match(svn('status', '--xml'), /item="deleted"/);
  assert.equal(svn('propget', 'svn:ignore', '.'), 'a.txt');
  assert.equal(fs.existsSync(path.join(wc, '.svn-logs')), false);
});

test('原上传命令遵循本地忽略，取消忽略后只提交指定文件', async (t) => {
  const { base, file, write, head, changes } = fixture(t);
  const commands = commandsFor(base);
  const uri = vscode.Uri.file(file('a.txt'));
  write('a.txt', '选择');
  write('b.txt', '保留');
  vscode.window.showInputBox = async () => '快捷提交';
  assert.ok(commands['vscode-svn.ignoreLocal']);
  await commands['vscode-svn.ignoreLocal'](uri);
  await commands['vscode-svn.uploadFile'](uri);
  assert.equal(head(), 1);
  await commands['vscode-svn.unignoreLocal'](uri);
  await commands['vscode-svn.uploadFile'](uri);
  assert.equal(head(), 2, messages.join('\n'));
  assert.equal(changes(), 'U   a.txt');
});

test('预览按正文编码解码并支持特殊路径、目录属性、未受控文件与二进制', async (t) => {
  const { service, wc, write, svn } = fixture(t);
  write('hello@2.txt', iconv.encode('旧文件\n', 'gbk'));
  svn('commit', '-m', '编码基线');
  write('hello@2.txt', iconv.encode('新文件\n', 'gbk'));
  write('新增 @.txt', '第一行\n第二行\n');
  write('图片.bin', Buffer.from([0, 1, 2]));
  write('大文件.txt', '正文\n'.repeat(3200));
  svn('propset', 'svn:ignore', '临时目录', '.');
  const entries = await service.candidates(wc);
  const diff = new SvnDiffProvider(service);
  const preview = (name) =>
    diff.preview(
      wc,
      entries.find((e) => e.displayName === name)
    );
  assert.equal(typeof diff.preview, 'function');
  const changed = await preview('hello@2.txt');
  assert.match(changed.diff, /-旧文件/);
  assert.match(changed.diff, /\+新文件/);
  assert.match((await preview('新增 @.txt')).diff, /\+第一行\n\+第二行/);
  assert.match((await preview('图片.bin')).notice, /二进制/);
  assert.equal((await preview('大文件.txt')).truncated, true);
  const dir = await preview('.');
  assert.equal(dir.directory, true);
  assert.match(dir.diff, /svn:ignore/);
});

test('原生差异对比保留基线，未托管文件使用空基线，已删文件使用空右侧', async (t) => {
  const { service, wc, write, file, svn } = fixture(t);
  write('a.txt', '修改');
  write('新文件.txt', '新增');
  svn('delete', 'b.txt');
  const entries = await service.candidates(wc);
  const diff = new SvnDiffProvider(service);
  const original = vscode.Uri.file;
  let provider;
  t.after(() => {
    vscode.Uri.file = original;
  });
  vscode.Uri.file = (fsPath) => ({
    fsPath,
    scheme: 'file',
    with: ({ scheme, query }) => ({ scheme, fsPath, toString: () => fsPath + '?' + query })
  });
  vscode.workspace.registerTextDocumentContentProvider = (_, p) => {
    provider = p;
  };
  vscode.workspace.onDidCloseTextDocument = () => {};
  registerDiffDocuments({ subscriptions: [] });
  const content = (uri) =>
    uri.scheme === 'file' ? fs.readFileSync(uri.fsPath, 'utf8') : provider.provideTextDocumentContent(uri);
  const comparisons = [];
  vscode.commands.executeCommand = async (cmd, left, right) => {
    assert.equal(cmd, 'vscode.diff');
    comparisons.push([content(left), content(right)]);
  };
  for (const name of ['a.txt', '新文件.txt', 'b.txt']) {
    await diff.showDiff(entries.find((e) => e.path === file(name)));
  }
  assert.deepEqual(comparisons, [
    ['base', '修改'],
    ['', '新增'],
    ['base', '']
  ]);
});

test('文件型外部引用不能通过目录全选、单文件或快捷上传提交到原路径', async (t) => {
  const { wc, service, file, write, svn, openCommitPanel, changes, head } = fixture(t);
  svn('propset', 'svn:externals', '^/a.txt linked.txt', '.');
  svn('commit', '-m', '文件型外部引用');
  svn('update');
  const target = file('linked.txt');
  write('linked.txt', '不能改到原件');
  write('b.txt', '只提交这个文件');
  const panel = await openCommitPanel();
  const files = panel.changes().files.map((f) => f.path);
  assert.deepEqual(files, [file('b.txt')]);
  assert.equal(await service.getFileStatus(target), '外部引用');
  assert.ok((await service.status(wc, false)).some((f) => f.path === target && f.fileExternal));
  assert.deepEqual((await openCommitPanel(target)).changes().files, []);
  assert.equal((await service.commit(target, '快捷上传')).status, 'skipped');
  await assert.rejects(service.commitFiles([target], '旧清单', wc, [], true), /变更清单/);
  await panel.receive({ command: 'commit', files, message: '核对全选范围' });
  assert.equal(head(), 3);
  assert.equal(changes(), 'U   b.txt');
  assert.equal(svn('cat', '-r', 'HEAD', 'a.txt'), 'base');
});

test('快捷上传拒绝把停止托管的文件直接提交为仓库删除', async (t) => {
  const { base, service, file, svn, head } = fixture(t);
  const commands = commandsFor(base);
  const target = file('a.txt');
  await service.changeSharedIgnore(target, 'untrack');
  vscode.window.showInputBox = async () => '快捷上传';
  await commands['vscode-svn.uploadFile'](vscode.Uri.file(target));
  assert.equal(head(), 1);
  assert.match(messages.join('\n'), /删除.*父目录/);
  assert.equal(svn('propget', 'svn:ignore', '.'), 'a.txt');
  assert.equal(fs.readFileSync(target, 'utf8'), 'base');
});

test('未受控符号链接的预览和 AI 差异都不读取另一工作副本的正文', async (t) => {
  const { wc, peer, service, file } = fixture(t);
  const other = path.join(peer, 'a.txt');
  fs.writeFileSync(other, '另一个工作副本的未提交正文');
  const link = file('linked');
  fs.symlinkSync(other, link, 'file');
  const entries = await service.candidates(wc);
  const diff = new SvnDiffProvider(service);
  const [summary] = await diff.collectDiffs(entries, wc);
  assert.doesNotMatch(summary, /另一个工作副本/);
  assert.match(summary, /仅文件名|链接/);
  assert.match((await diff.preview(wc, entries[0])).notice, /无法预览|链接/);
  assert.doesNotMatch(await diff.getDiff(link), /另一个工作副本/);
});

test('被排除的新增父目录不能作为必要目录隐式提交', async (t) => {
  const { wc, service, file, write, svn, head, openCommitPanel } = fixture(t);
  write('testDir.log/sub.txt');
  svn('add', 'testDir.log');
  svn('propset', 'team-data', '不应提交', 'testDir.log');
  const child = file('testDir.log/sub.txt');
  assert.deepEqual((await openCommitPanel()).changes().files, []);
  assert.deepEqual((await openCommitPanel(child)).changes().files, []);
  await assert.rejects(service.commitFiles([child], '只选择子项', wc), /排除/);
  await assert.rejects(service.commit(child, '快捷上传'), /排除/);
  assert.equal(head(), 1);
});

test('新增目录的属性可预览，提交子文件前必须明确勾选有属性的父目录', async (t) => {
  const { wc, service, file, write, svn, head, changes } = fixture(t);
  write('new/sub.txt');
  svn('add', 'new');
  svn('propset', 'team-data', '需核对', 'new');
  const dir = file('new');
  const child = file('new/sub.txt');
  const entries = await service.candidates(wc);
  const diff = new SvnDiffProvider(service);
  const preview = await diff.preview(
    wc,
    entries.find((e) => e.path === dir)
  );
  assert.match(preview.diff, /team-data/);
  assert.match(preview.diff, /需核对/);
  await assert.rejects(service.commitFiles([child], '只选文件', wc), /属性/);
  assert.equal(head(), 1);
  assert.equal((await service.commitFiles([dir, child], '包含属性', wc, entries)).status, 'committed');
  assert.equal(changes(), 'A   new/\nA   new/sub.txt');
});
