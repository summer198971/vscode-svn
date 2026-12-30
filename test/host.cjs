const vscode = require('vscode'),
  fs = require('fs'),
  path = require('path'),
  cp = require('child_process');
async function run() {
  const base = __dirname,
    wc = path.join(base, 'wc'),
    file = path.join(wc, 'test.txt'),
    uri = vscode.Uri.file(file);
  const assert = require('node:assert/strict');
  const expected = {
    命令: 31,
    本地忽略: [true, true],
    团队忽略: ['临时 @.txt', ''],
    工作副本发现: true,
    提交与日志面板: true,
    默认根目录检测结果: [true, true],
    更新前: ['未保存内容 base', true, 'base', true],
    更新后: ['未保存内容 base', true, 'base'],
    连续更新目录: ['peer', 'peer'],
    干净文件更新: 'peer',
    只读基线: ['peer'],
    结束: true
  };
  const write = (name, v) => {
    fs.appendFileSync(
      path.join(base, 'host-result.log'),
      name + ' ' + JSON.stringify(v) + String.fromCharCode(10)
    );
    if (name in expected) assert.deepEqual(v, expected[name], name);
  };
  const ext = vscode.extensions.getExtension('pengfeiSummer.vscode-svn-ai');
  write('环境', [vscode.version, ext?.extensionPath, ext?.packageJSON?.version]);
  await ext.activate();
  const registered = (await vscode.commands.getCommands(true)).filter((x) => x.startsWith('vscode-svn.'));
  write('命令', registered.length);
  assert.deepEqual(registered.sort(), ext.packageJSON.contributes.commands.map((c) => c.command).sort());
  const s = new (require(path.join(ext.extensionPath, 'out/svnService.js')).SvnService)();
  write('默认根目录检测结果', [await s.isInWorkingCopy(wc), await s.isInWorkingCopy(file)]);
  await vscode.workspace
    .getConfiguration('vscode-svn')
    .update('customSvnRoot', wc, vscode.ConfigurationTarget.Workspace);
  const doc = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(doc);
  await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), '未保存内容 '));
  write('更新前', [doc.getText(), doc.isDirty, fs.readFileSync(file, 'utf8'), await s.isInWorkingCopy(file)]);
  setTimeout(() => cp.execFileSync('python3', [path.join(base, 'dismiss.py')]), 1800);
  await vscode.commands.executeCommand('vscode-svn.updateFile', uri);
  write('更新后', [doc.getText(), doc.isDirty, fs.readFileSync(file, 'utf8')]);
  await vscode.commands.executeCommand('workbench.action.files.revert');
  for (const n of ['first', 'second'])
    await vscode.commands.executeCommand('vscode-svn.updateDirectory', vscode.Uri.file(path.join(wc, n)));
  write(
    '连续更新目录',
    ['first', 'second'].map((k) => fs.readFileSync(path.join(wc, k, 'file.txt'), 'utf8'))
  );
  await vscode.commands.executeCommand('vscode-svn.updateFile', uri);
  write('干净文件更新', fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, '修改内容');
  const command = (name, target) => vscode.commands.executeCommand('vscode-svn.' + name, target);
  const hasTab = (title) =>
    vscode.window.tabGroups.all.some((group) => group.tabs.some((tab) => tab.label === title));
  async function waitForTabs(titles) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (titles.every(hasTab)) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    write(
      '实际打开的标签',
      vscode.window.tabGroups.all.flatMap((group) => group.tabs.map((tab) => tab.label))
    );
    return false;
  }
  write('本地忽略', [await command('ignoreLocal', uri), await command('unignoreLocal', uri)]);
  const other = vscode.Uri.file(path.join(wc, '临时 @.txt'));
  fs.writeFileSync(other.fsPath, '测试');
  const state = () =>
    cp.execFileSync('svn', ['status', '--xml', '--no-ignore', '--', '临时 @.txt@'], {
      cwd: wc,
      encoding: 'utf8'
    });
  const rules = () =>
    cp.execFileSync('svn', ['proplist', '--verbose', '--xml', '.'], { cwd: wc, encoding: 'utf8' });
  assert.equal(await command('ignoreShared', other), true);
  const rule =
    rules().includes('临时 @.txt') && state().includes('item="ignored"') ? '临时 @.txt' : '忽略失败';
  assert.equal(await command('unignoreShared', other), true);
  write('团队忽略', [
    rule,
    !rules().includes('svn:ignore') && state().includes('unversioned') ? '' : '取消失败'
  ]);
  await command('openChanges', vscode.Uri.file(path.join(base, 'discovery')));
  write('工作副本发现', await waitForTabs(['SVN 提交 · nested']));
  await vscode.commands.executeCommand('vscode-svn.commitFile', uri);
  await vscode.commands.executeCommand('vscode-svn.uploadFolder', vscode.Uri.file(wc));
  await vscode.commands.executeCommand('vscode-svn.viewLog', vscode.Uri.file(wc));
  write('提交与日志面板', await waitForTabs(['SVN 提交 · test.txt', 'SVN 提交 · wc', 'SVN 日志 · wc']));
  const diff = new (require(path.join(ext.extensionPath, 'out/diffProvider.js')).SvnDiffProvider)(s);
  await diff.showDiff(file);
  write(
    '只读基线',
    vscode.workspace.textDocuments.filter((doc) => doc.uri.scheme === 'svn-snapshot').map((d) => d.getText())
  );
  write('结束', true);
}
module.exports = { run };
