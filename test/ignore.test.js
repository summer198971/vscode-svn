const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { fixture, SvnService, answer } = require('./fixture');

function localService() {
  const values = new Map();
  const context = {
    globalState: {
      get: (key, fallback) => values.get(key) ?? fallback,
      async update(key, value) {
        await Promise.resolve();
        values.set(key, value);
      }
    }
  };
  return { context, service: new SvnService(context) };
}

async function visible(service, wc) {
  return service.filterCandidates(await service.candidates(wc), wc);
}

test('仅本地忽略按路径持久化，隔离同名前缀、其他检出和嵌套工作副本', async (t) => {
  const { wc, file, write, peer, run, repo, svn, head } = fixture(t);
  const { service, context } = localService();
  const filter = service.filterService;
  write('a.txt', '本地改动');
  write('b.txt', '其他改动');
  write('new/sub/file');
  write('new2/file');
  run('svn', 'checkout', pathToFileURL(repo).href, file('new/inner'));
  await Promise.all([file('a.txt'), file('new')].map((f) => filter.setLocalIgnore(f, true)));
  assert.equal(filter.isLocallyIgnored(file('new/sub/file')), true);
  assert.equal(filter.isLocallyIgnored(file('new2/file')), false);
  assert.equal(filter.isLocallyIgnored(file('new/inner/a.txt')), false);
  assert.equal(filter.isLocallyIgnored(path.join(peer, 'a.txt')), false);
  assert.equal(new SvnService(context).filterService.isLocallyIgnored(file('a.txt')), true);
  assert.deepEqual(
    (await visible(service, wc)).map((e) => e.displayName),
    ['b.txt', 'new2', path.join('new2', 'file')]
  );
  assert.equal(
    (await service.commitFiles([file('a.txt'), file('b.txt')], '不能部分提交', wc)).status,
    'skipped'
  );
  assert.equal((await service.commit(file('new/sub/file'), '不能添加')).status, 'skipped');
  assert.equal(head(), 1);
  assert.match(svn('status', 'a.txt'), /^M/);
  assert.equal(svn('proplist', '.'), '');
  await assert.rejects(service.changeSharedIgnore(file('a.txt'), 'untrack'), /本地忽略/);
  await filter.setLocalIgnore(file('a.txt'), false);
  assert.equal((await service.commit(file('a.txt'), '取消本地忽略')).status, 'committed');
});

test('拒绝管理目录、工作副本外路径、嵌套根和未受控父目录，保持已有状态', async (t) => {
  const { wc, file, write, repo, run, base, svn } = fixture(t);
  const { service } = localService();
  write('untracked/new.txt');
  run('svn', 'checkout', pathToFileURL(repo).href, file('inner'));
  const outside = path.join(base, 'outside');
  fs.writeFileSync(outside, 'outside');
  for (const target of [outside, file('.svn/wc.db')]) {
    await assert.rejects(service.filterService.setLocalIgnore(target, true));
    await assert.rejects(service.changeSharedIgnore(target, 'ignore'));
  }
  for (const target of [wc, file('inner'), file('untracked/new.txt'), file('a.txt')]) {
    await assert.rejects(service.changeSharedIgnore(target, 'ignore'));
  }
  await assert.rejects(service.changeSharedIgnore(file('untracked'), 'untrack'));
  assert.equal(svn('proplist', '.'), '');
});

test('并发团队忽略写入精确名称，取消后保留通配、空行和其他规则', async (t) => {
  const { file, write, service, svn } = fixture(t);
  const names = ['-选项 @2 &$.txt', 'a[1].txt'];
  if (process.platform !== 'win32') names.push('q?*.txt');
  for (const name of [...names, 'a1.txt', 'q12.txt']) write(name);
  svn('propset', 'svn:ignore', '*.bak\n\n  保留  \n', '.');
  await Promise.all(names.map((f) => service.changeSharedIgnore(file(f), 'ignore')));
  await service.changeSharedIgnore(file('a[1].txt'), 'ignore');
  for (const name of names) assert.equal(await service.getFileStatus(file(name)), '已忽略');
  for (const name of ['a1.txt', 'q12.txt'])
    assert.equal(await service.getFileStatus(file(name)), '未版本控制');
  await Promise.all(names.map((f) => service.changeSharedIgnore(file(f), 'unignore')));
  assert.equal(svn('propget', '--strict', 'svn:ignore', '.'), '*.bak\n\n  保留');
  write('only.bak');
  await service.changeSharedIgnore(file('only.bak'), 'unignore');
  assert.equal(await service.getFileStatus(file('only.bak')), '已忽略');
  await assert.rejects(service.changeSharedIgnore(file('x\ny'), 'ignore'));
});

test('停止托管被过滤的已修改文件，父目录属性和删除可一起提交且保留原内容', async (t) => {
  const { wc, file, write, service, svn, changes, head } = fixture(t);
  write('target/private.log');
  write('target/sibling.log');
  svn('add', '--no-ignore', 'target');
  svn('commit', '-m', '初始目录');
  svn('update');
  write('target/private.log', '保留的本地修改');
  write('target/sibling.log', '不提交');
  const target = file('target/private.log');
  await service.changeSharedIgnore(target, 'untrack');
  const entries = await visible(service, wc);
  assert.deepEqual(
    entries.map((e) => [e.path, e.type]),
    [
      [file('target'), 'modified'],
      [target, 'deleted']
    ]
  );
  assert.equal(
    (
      await service.commitFiles(
        entries.map((e) => e.path),
        '停止托管',
        wc,
        entries
      )
    ).status,
    'committed'
  );
  assert.equal(head(), 3);
  assert.equal(changes(), '_U  target/\nD   target/private.log');
  assert.equal(fs.readFileSync(target, 'utf8'), '保留的本地修改');
  assert.equal(await service.getFileStatus(target), '已忽略');
  assert.match(svn('status', 'target/sibling.log'), /^M/);
  await service.changeSharedIgnore(target, 'unignore');
  assert.deepEqual(
    (await visible(service, wc)).map((e) => e.path),
    [file('target')]
  );
  assert.equal(svn('proplist', 'target'), '');
});

test('停止托管目录仍确认整个子树，取消不提交，本地深层文件始终保留', async (t) => {
  const { wc, write, file, service, svn, head, changes } = fixture(t);
  write('dist/sub/data.log');
  svn('add', '--no-ignore', 'dist');
  svn('commit', '-m', '目录');
  svn('update');
  await service.changeSharedIgnore(file('dist'), 'untrack');
  const entries = await visible(service, wc);
  assert.deepEqual(
    entries.map((e) => e.path),
    [wc, file('dist')]
  );
  const commit = () => service.commitFiles([wc, file('dist')], '目录停止托管', wc, entries);
  assert.equal((await commit()).status, 'cancelled');
  assert.equal(head(), 2);
  answer('确认提交');
  assert.equal((await commit()).status, 'committed');
  assert.equal(changes(), '_U  /\nD   dist/');
  assert.equal(fs.readFileSync(file('dist/sub/data.log'), 'utf8'), 'base');
});

test('新增未提交的文件停止托管时只需提交父属性，删除失败恢复原规则', async (t) => {
  const { wc, write, file, service, svn } = fixture(t);
  write('new.txt');
  svn('add', 'new.txt');
  await service.changeSharedIgnore(file('new.txt'), 'untrack');
  assert.equal(await service.getFileStatus(file('new.txt')), '已忽略');
  assert.deepEqual(
    (await visible(service, wc)).map((e) => e.path),
    [wc]
  );
  const run = service.executeSvnCommand.bind(service);
  service.executeSvnCommand = async (args, ...rest) => {
    if (args[0] === 'delete') throw new Error('模拟登记删除失败');
    return run(args, ...rest);
  };
  await assert.rejects(service.changeSharedIgnore(file('a.txt'), 'untrack'), /登记删除失败/);
  assert.equal(svn('propget', 'svn:ignore', '.'), 'new.txt');
  assert.equal(await service.getFileStatus(file('a.txt')), '无修改');
});

test('单文件携带预览状态仍只复查目标，过期的停止托管例外不能绕过过滤', async (t) => {
  const { wc, file, service, write, head } = fixture(t);
  const target = file('note.log');
  await service.changeSharedIgnore(target, 'untrack');
  const entries = await visible(service, wc);
  await service.changeSharedIgnore(target, 'unignore');
  assert.equal((await service.commitFiles([target], '已取消规则', wc, entries, true)).status, 'skipped');
  assert.equal(head(), 1);
  write('a.txt', '改动');
  const expected = await service.status(file('a.txt'));
  service.candidates = async () => assert.fail('普通单文件不应重新扫描整个工作副本');
  assert.equal(
    (await service.commitFiles([file('a.txt')], '单文件', wc, expected, true)).status,
    'committed'
  );
});

test('移动、目录内冲突和本地忽略子项阻止登记整目录删除', async (t) => {
  const { wc, write, file, svn, peer, run } = fixture(t);
  const { service } = localService();
  write('src/sub/a');
  svn('add', 'src');
  svn('commit', '-m', '子目录');
  svn('update');
  svn('move', 'a.txt', 'src/moved');
  await assert.rejects(service.changeSharedIgnore(file('src/moved'), 'untrack'), /移动/);
  await assert.rejects(service.changeSharedIgnore(file('src'), 'untrack'), /移动/);
  svn('revert', '-R', '.');
  await service.filterService.setLocalIgnore(file('src/sub/a'), true);
  await assert.rejects(service.changeSharedIgnore(file('src'), 'untrack'), /本地忽略/);
  await service.filterService.setLocalIgnore(file('src/sub/a'), false);
  run('svn', 'update', peer);
  fs.writeFileSync(path.join(peer, 'src/sub/a'), '远端');
  run('svn', 'commit', '-m', '冲突', peer);
  write('src/sub/a', '本地');
  svn('update', '--accept', 'postpone');
  await assert.rejects(service.changeSharedIgnore(file('src'), 'untrack'), /冲突/);
  assert.equal(svn('proplist', '.'), '');
  assert.ok((await service.status(wc)).some((e) => e.type === 'conflict'));
});

test('已添加目录的共享规则可单独提交，目录中其他被过滤的文件不提交', async (t) => {
  const { wc, file, write, service, svn, changes } = fixture(t);
  write('build/new.txt');
  write('build/other.txt');
  svn('add', 'build');
  await service.changeSharedIgnore(file('build/new.txt'), 'untrack');
  const entries = await visible(service, wc);
  assert.deepEqual(
    entries.map((e) => e.path),
    [file('build')]
  );
  assert.equal((await service.commitFiles([file('build')], '目录忽略', wc, entries)).status, 'committed');
  assert.equal(changes(), 'A   build/');
  assert.equal(await service.getFileStatus(file('build/new.txt')), '已忽略');
  assert.equal(await service.getFileStatus(file('build/other.txt')), '已添加');
});

test('本地规则写入失败不污染内存，跨检出并发设置和取消后仍保持正确', async (t) => {
  const { peer, file } = fixture(t);
  const { service, context } = localService();
  const filter = service.filterService;
  const save = context.globalState.update;
  context.globalState.update = async () => {
    throw Error('模拟存储故障');
  };
  await assert.rejects(filter.setLocalIgnore(file('a.txt'), true), /存储故障/);
  assert.equal(filter.isLocallyIgnored(file('a.txt')), false);
  context.globalState.update = save;
  const second = path.join(peer, 'b.txt');
  await Promise.all([filter.setLocalIgnore(file('a.txt'), true), filter.setLocalIgnore(second, true)]);
  const existing = new SvnService(context).filterService;
  for (const f of [file('a.txt'), second]) assert.equal(existing.isLocallyIgnored(f), true);
  assert.equal(await filter.setLocalIgnore(file('a.txt'), true), false);
  await filter.setLocalIgnore(file('a.txt'), false);
  assert.equal(filter.isLocallyIgnored(second), true);
});

test(
  '符号链接不能修改另一工作副本，名称中的反斜杠只匹配自身',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { file, write, peer, run, service } = fixture(t);
    fs.symlinkSync(peer, file('link'), 'dir');
    fs.writeFileSync(path.join(peer, 'extra'), '外部');
    await assert.rejects(service.changeSharedIgnore(file('link/extra'), 'ignore'));
    assert.equal(run('svn', 'proplist', peer), '');
    write('a\\b');
    write('ab');
    await service.changeSharedIgnore(file('a\\b'), 'ignore');
    assert.equal(await service.getFileStatus(file('a\\b')), '已忽略');
    assert.equal(await service.getFileStatus(file('ab')), '未版本控制');
  }
);

test('目录面板展示被过滤的停止托管项，提交同一版本后其他工作副本收到删除', async (t) => {
  const { file, write, service, openCommitPanel, changes, head, run, peer } = fixture(t);
  write('note.log', '只在本地保留');
  write('b.txt', '不选中的变更');
  await service.changeSharedIgnore(file('note.log'), 'untrack');
  const panel = await openCommitPanel();
  const selected = panel.changes().files.filter((e) => e.displayName !== 'b.txt');
  assert.deepEqual(
    selected.map((e) => e.label),
    ['属性已修改', '停止托管']
  );
  await panel.receive({ command: 'commit', files: selected.map((e) => e.path), message: '共享忽略' });
  assert.equal(head(), 2);
  assert.equal(changes(), '_U  /\nD   note.log');
  assert.equal(fs.readFileSync(file('note.log'), 'utf8'), '只在本地保留');
  run('svn', 'update', peer);
  assert.equal(fs.existsSync(path.join(peer, 'note.log')), false);
  assert.equal(run('svn', 'propget', 'svn:ignore', peer), 'note.log');
});

test('外部文件不可停止托管，普通文件的属性变化会使旧预览失效', async (t) => {
  const { wc, service, file, write, svn, head } = fixture(t);
  svn('propset', 'svn:externals', '^/a.txt linked.txt', '.');
  svn('commit', '-m', '文件形式的外部引用');
  svn('update');
  await assert.rejects(service.changeSharedIgnore(file('linked.txt'), 'untrack'), /外部/);
  assert.doesNotMatch(svn('proplist', '.'), /svn:ignore/);
  write('b.txt', '正文');
  const entries = await service.candidates(wc);
  svn('propset', 'comment', '预览后添加的属性', 'b.txt');
  await assert.rejects(service.commitFiles([file('b.txt')], '预览过期', wc, entries, true), /状态已变化/);
  assert.equal(head(), 2);
});

test('已忽略的新目录不能通过深层单文件或旧预览登记，嵌套工作副本单独提交', async (t) => {
  const { wc, service, file, write, svn, head, repo, run } = fixture(t);
  write('cache/sub/new.txt');
  const entries = await service.candidates(wc);
  await service.changeSharedIgnore(file('cache'), 'ignore');
  const target = file('cache/sub/new.txt');
  assert.equal((await service.commit(target, '忽略目录')).status, 'skipped');
  await assert.rejects(service.commitFiles([target], '旧预览', wc, entries), /清单|状态/);
  assert.equal(svn('status', 'cache'), 'I       cache');
  const inner = file('inner');
  run('svn', 'checkout', pathToFileURL(repo).href, inner);
  write('inner/b.txt', '内层改动');
  const nested = file('inner/b.txt');
  const nestedEntries = await service.candidates(inner);
  await assert.rejects(
    service.commitFiles([nested], '禁止跨工作副本', wc, nestedEntries, true),
    /清单|工作副本/
  );
  assert.equal(head(), 1);
  assert.equal(
    (await service.commitFiles([nested], '独立提交', inner, nestedEntries, true)).status,
    'committed'
  );
});

test('停止托管目录后不再把本地新增子项列为待添加，原内容和嵌套工作副本不变', async (t) => {
  const { wc, write, file, svn, run, repo } = fixture(t);
  const { service } = localService();
  write('src/sub/base.ts');
  svn('add', 'src');
  svn('commit', '-m', '目录');
  svn('update');
  write('src/sub/local.txt');
  write('src/drafts/note.txt');
  run('svn', 'checkout', pathToFileURL(repo).href, file('src/inner'));
  await service.filterService.setLocalIgnore(file('src/inner/a.txt'), true);
  await service.changeSharedIgnore(file('src'), 'untrack');
  assert.deepEqual(
    (await visible(service, wc)).map((e) => e.path),
    [wc, file('src')]
  );
  assert.deepEqual(await service.candidates(file('src/sub/local.txt')), []);
  assert.equal((await service.commit(file('src/sub/local.txt'), '不能登记到已删除目录')).status, 'skipped');
  assert.equal(await service.workingCopyRoot(file('src/inner/a.txt')), file('src/inner'));
  assert.equal(fs.readFileSync(file('src/drafts/note.txt'), 'utf8'), 'base');
});
