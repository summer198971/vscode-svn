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
    命令: 25,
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
  write('命令', (await vscode.commands.getCommands(true)).filter((x) => x.startsWith('vscode-svn.')).length);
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
  await vscode.commands.executeCommand('vscode-svn.commitFile', uri);
  await vscode.commands.executeCommand('vscode-svn.uploadFolder', vscode.Uri.file(wc));
  await vscode.commands.executeCommand('vscode-svn.viewLog', vscode.Uri.file(wc));
  const diff = new (require(path.join(ext.extensionPath, 'out/diffProvider.js')).SvnDiffProvider)(s);
  await diff.showDiff(file);
  write(
    '只读基线',
    vscode.workspace.textDocuments.filter((doc) => doc.uri.scheme === 'svn-snapshot').map((d) => d.getText())
  );
  write('结束', true);
}
module.exports = { run };
