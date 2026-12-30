const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture, answer, vscode, settings, validateMessage } = require('./fixture');
const fs = require('node:fs'),
  path = require('node:path');
test('目录、受控文件及嵌套新文件都能定位工作副本', async (t) => {
  const { file, wc, service, write } = fixture(t);
  write('new/sub/new.txt');
  for (const f of [wc, file('a.txt'), file('new/sub/new.txt')])
    assert.equal(await service.isInWorkingCopy(f), true, f);
  assert.equal(await service.getFileStatus(file('new/sub/new.txt')), '未版本控制');
  assert.equal(await service.isInWorkingCopy(path.dirname(wc)), false);
});

test('取消过期提交不会回退成单文件提交', async (t) => {
  const { file, peer, run, write, panel, head, closed, saved } = fixture(t);
  write('a.txt', 'local');
  write('b.txt', 'local');
  fs.writeFileSync(path.join(peer, 'b.txt'), 'peer');
  run('svn', 'commit', peer, '-m', '远端修改');
  await panel._updateFileStatuses();
  await panel._commitFiles([file('a.txt'), file('b.txt')], '批量修改');
  assert.equal(head(), 2);
  assert.equal(closed(), false);
  assert.deepEqual(saved, []);
  answer('仅更新不重试');
  await panel._commitFiles([file('a.txt'), file('b.txt')], '批量修改');
  assert.equal(head(), 2);
  assert.equal(closed(), false);
  assert.deepEqual(saved, []);
  assert.equal(
    panel._fileStatuses.some((s) => s.type === 'conflict'),
    true
  );
  assert.deepEqual(panel._fileStatuses.map((x) => x.displayName).sort(), ['a.txt', 'b.txt']);
});

test('单次提交按字面量处理特殊字符及多行消息', async (t) => {
  const { file, write, service, wc, svn, head, changes } = fixture(t);
  const names = ['cost$2.txt', 'hello@2.txt', '-a a.txt'];
  for (const name of [...names, 'cost.txt']) write(name, 'changed');
  const result = await service.commitFiles(names.map(file), '第一行\n第二行 $2', wc);
  assert.equal(result.status, 'committed');
  assert.equal(result.revision, '2');
  assert.equal(head(), 2);
  assert.deepEqual(
    changes()
      .split('\n')
      .map((s) => s.slice(4))
      .sort(),
    names.sort()
  );
  assert.match(svn('status', 'cost.txt'), /^M/);
  assert.match(svn('log', '-r', '2'), /第一行\n第二行 \$2/);
});

test('新目录展开后只提交明确目标和新增父目录', async (t) => {
  const { file, write, service, wc, changes, svn, panel } = fixture(t);
  for (const name of ['dev/sub/pick.ts', 'dev/other.txt', 'dev/test.log', 'dev/target/out.txt', 'dev/obj.o'])
    write(name);
  await panel._updateFileStatuses();
  const paths = panel._fileStatuses.map((s) => s.displayName.replaceAll('\\', '/'));
  assert.ok(paths.includes('dev/sub/pick.ts'));
  assert.ok(!paths.some((f) => /target|test.log|obj.o/.test(f)));
  assert.equal((await service.commitFiles([file('dev/sub/pick.ts')], '选择子项', wc)).status, 'committed');
  assert.equal(changes(), 'A   dev/\nA   dev/sub/\nA   dev/sub/pick.ts');
  assert.match(svn('status'), /other.txt/);
  write('added/note.log');
  write('added/pick.ts');
  write('added/other.ts');
  svn('add', 'added');
  await service.commitFiles([file('added'), file('added/pick.ts')], '选择新增目录', wc);
  assert.equal(changes(), 'A   added/\nA   added/pick.ts');
});

test('变更列表、属性和移动来源均在结构化状态内', async (t) => {
  const { file, write, service, wc, svn, changes } = fixture(t);
  svn('propset', 'review', 'yes', 'a.txt');
  svn('move', 'b.txt', 'rename.txt');
  write('cost.txt', 'new');
  svn('changelist', '业务 A', 'cost.txt');
  const list = await service.status(wc);
  const find = (name) => list.find((s) => s.path === file(name));
  assert.equal(find('a.txt').props, 'modified');
  assert.equal(find('rename.txt').movedFrom, file('b.txt'));
  assert.equal(find('cost.txt').changelist, '业务 A');
  assert.equal(await service.getFileStatus(file('cost.txt')), '已修改');
  await assert.rejects(service.commitFiles([file('rename.txt')], '只选一端', wc), /移动/);
  await service.commitFiles([file('b.txt'), file('rename.txt')], '移动文件', wc);
  assert.match(changes(), /rename.txt/);
});

test('跳过、无变化和未保存文档均不能误报成功', async (t) => {
  const { file, service, head } = fixture(t);
  assert.equal((await service.commit(file('note.log'), '过滤')).status, 'skipped');
  assert.equal((await service.commit(file('a.txt'), '无修改')).status, 'unchanged');
  vscode.workspace.textDocuments = [
    {
      uri: vscode.Uri.file(file('a.txt')),
      isDirty: true,
      save: async () => {
        throw Error('取消时不能保存');
      }
    }
  ];
  assert.equal((await service.update(file('a.txt'))).status, 'cancelled');
  assert.equal(head(), 1);
});

test('仅更新不会误报提交，显式重试只产生一个版本', async (t) => {
  const { file, wc, peer, write, run, service, head, changes, svn } = fixture(t);
  const other = path.join(peer, 'b.txt');
  const updatePeer = (content) => {
    fs.writeFileSync(other, content);
    run('svn', 'commit', peer, '-m', '其他提交');
  };
  updatePeer('first\n1\n2\n3\nlast\n');
  svn('update');
  write('b.txt', 'local\n1\n2\n3\nlast\n');
  write('a.txt', 'local');
  updatePeer('first\n1\n2\n3\npeer\n');
  answer('仅更新不重试');
  assert.equal((await service.commitFiles([file('a.txt'), file('b.txt')], '批量', wc)).status, 'updated');
  assert.equal(head(), 3);
  updatePeer('first\n1\n2\n3\npeer2\n');
  answer(['更新后确认重试', '重新提交']);
  assert.equal((await service.commitFiles([file('a.txt'), file('b.txt')], '批量', wc)).status, 'committed');
  assert.equal(head(), 5);
  assert.equal(changes(), 'U   a.txt\nU   b.txt');
  assert.match(fs.readFileSync(file('b.txt'), 'utf8'), /^local[\s\S]*peer2/);
});
test('确认新增文件、缺失文件、全局忽略和自定义根路径', async (t) => {
  const { wc, write, file, service, svn, panel, changes, head } = fixture(t);
  settings.customSvnRoot = wc;
  settings.showMissingFiles = false;
  svn('propset', 'svn:global-ignores', '*.tempfile', '.');
  write('new/sub/log.tempfile');
  write('new/sub/新文件.txt');
  fs.unlinkSync(file('b.txt'));
  await panel._updateFileStatuses();
  assert.ok(!panel._fileStatuses.some((e) => /b.txt|tempfile/.test(e.path)));
  assert.equal((await service.commit(file('new/sub/新文件.txt'), '新增')).status, 'committed');
  assert.match(changes(), /新文件/);
  assert.equal((await service.commit(file('b.txt'), '删除')).status, 'cancelled');
  assert.equal(head(), 2);
  answer('确认提交');
  assert.equal((await service.commit(file('b.txt'), '删除')).status, 'committed');
  assert.match(changes(), /D   b.txt/);
});
test('校验空白消息、排除规则和未知状态', async (t) => {
  const { service, wc, file, write, changes } = fixture(t);
  assert.ok(validateMessage('   '));
  settings.allowEmptyCommitMessage = true;
  assert.equal(validateMessage('\n'), undefined);
  settings.excludeFolders = ['forbidden'];
  settings.excludeFiles = ['*.md'];
  write('forbidden/test.ts');
  write('file.md');
  write('a.txt', 'changed');
  assert.equal((await service.commit(file('file.md'), '')).status, 'skipped');
  assert.equal((await service.commit(file('forbidden/test.ts'), '')).status, 'skipped');
  assert.equal((await service.commit(file('a.txt'), '')).status, 'committed');
  assert.equal(changes(), 'U   a.txt');
  service.candidates = async () => [{ path: file('a.txt'), type: 'unknown' }];
  await assert.rejects(service.commitFiles([file('a.txt')], '', wc), /异常状态/);
});
test('目录复制、移动和删除必须确认子树，排除项阻止整树提交', async (t) => {
  const { wc, svn, write, file, service, head, changes } = fixture(t);
  write('source/a');
  write('source/b');
  svn('add', 'source');
  svn('commit', '-m', '目录');
  svn('update');
  svn('cp', 'source', 'copy');
  assert.equal((await service.commitFiles([file('copy')], '复制', wc)).status, 'cancelled');
  assert.equal(head(), 2);
  answer('确认提交');
  assert.equal((await service.commitFiles([file('copy')], '复制', wc)).status, 'committed');
  assert.match(changes(), /copy\//);
  svn('update');
  svn('move', 'copy', 'dest');
  assert.equal((await service.commitFiles([file('copy'), file('dest')], '移动', wc)).status, 'committed');
  svn('update');
  svn('delete', 'dest');
  settings.excludeFiles = ['b'];
  await assert.rejects(service.commitFiles([file('dest')], '删除', wc), /排除项/);
  assert.equal(head(), 4);
  settings.excludeFiles = [];
  assert.equal((await service.commitFiles([file('dest')], '删除', wc)).status, 'committed');
  assert.equal(changes(), 'D   dest/');
});
test('新建目录可直接打开，嵌套的其他工作副本与外部项目均隔离', async (t) => {
  const { wc, repo, write, run, file, service } = fixture(t);
  write('feature/deep/pick.ts');
  run('svn', 'checkout', require('node:url').pathToFileURL(repo).href, file('feature/inner'));
  settings.customSvnRoot = wc;
  assert.equal(await service.workingCopyRoot(file('feature/inner/a.txt')), file('feature/inner'));
  const entries = await service.candidates(file('feature/deep'));
  assert.ok(entries.some((e) => e.displayName === 'pick.ts'));
  assert.ok(!(await service.candidates(wc)).some((e) => e.path.includes('inner')));
  assert.equal(
    (await service.commitFiles([file('feature/deep/pick.ts')], '新增', file('feature/deep'), entries)).status,
    'committed'
  );
});

test('真实外部工作副本单独识别，父目录提交不包含外部修改', async (t) => {
  const { file, wc, write, svn, service, changes } = fixture(t);
  write('lib/tool.ts');
  svn('add', 'lib');
  svn('propset', 'svn:externals', '^/lib external', '.');
  svn('commit', '-m', '外部项目');
  svn('update');
  write('external/tool.ts', '外部工作副本');
  write('a.txt', '主工作副本');
  assert.equal(await service.workingCopyRoot(file('external/tool.ts')), file('external'));
  assert.deepEqual(
    (await service.candidates(wc)).map((f) => f.displayName),
    ['a.txt']
  );
  await service.commitFiles([file('a.txt')], '主目录', wc);
  assert.equal(changes(), 'U   a.txt');
  assert.match(svn('status', 'external'), /tool.ts/);
});

test('新目录预览遵守客户端全局忽略覆盖项，登记前后均不引入被忽略内容', async (t) => {
  const { wc, base, write, service, file, changes } = fixture(t);
  const home = process.env.HOME,
    appdata = process.env.APPDATA;
  process.env.HOME = base;
  process.env.APPDATA = base;
  t.after(() => {
    for (const [key, value] of Object.entries({ HOME: home, APPDATA: appdata }))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  const dir = path.join(base, process.platform === 'win32' ? 'Subversion' : '.subversion');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'config'), '[miscellany]\nglobal-ignores = *.ignoreme\n  *.alsoignore\n');
  write('new/file.ignoreme');
  write('new/file.alsoignore');
  write('new/keep.o');
  assert.deepEqual(
    (await service.candidates(wc)).map((e) => e.displayName),
    ['new', path.join('new', 'keep.o')]
  );
  await service.commitFiles([file('new/keep.o')], '保留自定义规则允许的文件', wc);
  assert.equal(changes(), 'A   new/\nA   new/keep.o');
});

test('配置根目录下的深层新文件直接定位，仍优先发现内层工作副本', async (t) => {
  const { service, wc, file, write } = fixture(t);
  settings.customSvnRoot = wc;
  write('new/one/two/three/f.txt');
  let calls = 0;
  const execute = service.executeSvnCommand.bind(service);
  service.executeSvnCommand = (...args) => {
    calls++;
    return execute(...args);
  };
  assert.equal(await service.workingCopyRoot(file('new/one/two/three/f.txt')), wc);
  assert.equal(calls, 1);
});

test('过期取消后仓库无新增版本，本地已登记的新增文件保留原内容', async (t) => {
  const { wc, write, file, service, peer, run, head } = fixture(t);
  fs.writeFileSync(path.join(peer, 'a.txt'), '服务器内容');
  run('svn', 'commit', peer, '-m', '远端');
  write('a.txt', '本地');
  write('new.ts', '未提交的新文件');
  assert.equal((await service.commitFiles([file('a.txt'), file('new.ts')], '一组修改', wc)).status, 'cancelled');
  assert.equal(head(), 2);
  assert.equal(await service.getFileStatus(file('new.ts')), '已添加');
  assert.equal(fs.readFileSync(file('new.ts'), 'utf8'), '未提交的新文件');
});
