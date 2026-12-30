const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path');
const iconv = require('iconv-lite');
const {
  fixture,
  settings,
  vscode,
  revisionInfo,
  HistoryQuery,
  remoteChanges,
  decodeFile,
  SvnDiffProvider,
  registerDiffDocuments,
  snapshot,
  SvnLogPanel,
  AiCacheService
} = require('./fixture');

test('日期同日、跨日、作者、单版本和分页结束均遵守筛选边界', async (t) => {
  const { wc, service, svn, write, run, repo, base } = fixture(t);
  for (let i = 2; i <= 5; i++) {
    write('a.txt', 'change ' + i);
    svn('commit', '-m', '修订 ' + i);
  }
  for (let r = 1; r <= 5; r++) {
    const file = path.join(base, 'date');
    const stamp = new Date(
      2026,
      7,
      r === 1 ? 2 : r === 5 ? 4 : 3,
      r === 4 ? 23 : 0,
      r === 4 ? 59 : 0,
      r === 4 ? 59 : 0
    );
    fs.writeFileSync(file, stamp.toISOString().replace('Z', '000Z'));
    run('svnadmin', 'setrevprop', repo, '-r', String(r), 'svn:date', file);
  }
  const query = new HistoryQuery({ useDate: true, startDate: '2026-08-03', endDate: '2026-08-03' });
  const next = async (q) => (await q.next(service, wc, wc, 2)).map((e) => e.revision);
  assert.deepEqual(await next(query), ['4', '3']);
  assert.deepEqual(await next(query), ['2']);
  assert.equal(query.more, false);
  assert.deepEqual(await next(query), []);
  const one = new HistoryQuery({ revision: '3' });
  assert.deepEqual(await next(one), ['3']);
  assert.equal(one.more, false);
  assert.deepEqual(await next(new HistoryQuery({ revision: '2:4', content: '修订 4' })), ['4']);
  assert.deepEqual(await next(new HistoryQuery({ revision: '5,2,2' })), ['5', '2']);
  assert.deepEqual(await next(new HistoryQuery({ author: '不存在的用户' })), []);
  assert.throws(() => new HistoryQuery({ useDate: true, startDate: '2026-10-10', endDate: '2026-01-01' }));
});
test('实际扫描版本推进，跨多个无匹配的批次后仍能找到记录', async () => {
  let calls = 0;
  const svn = {
    executeSvnCommand: async (args) => {
      const range = args[args.indexOf('-r') + 1];
      const high = range.startsWith('HEAD') ? 121 : Number(range.split(':')[0]);
      calls++;
      return (
        '<log>' +
        Array.from(
          { length: Math.min(high, 50) },
          (_, i) =>
            '<logentry revision="' +
            (high - i) +
            '"><msg>' +
            ([121, 21, 1].includes(high - i) ? '命中' : '跳过') +
            '</msg><date>2026-12-01T00:00:00Z</date></logentry>'
        ).join('') +
        '</log>'
      );
    }
  };
  const q = new HistoryQuery({ content: '命中' });
  const revisions = [];
  while (q.more) revisions.push(...(await q.next(svn, 'x', '.', 1)).map((e) => e.revision));
  assert.deepEqual(revisions, ['121', '21', '1']);
  assert.equal(calls, 3);
});
test('混合基线、最后修改和远端状态分离，根目录规范为斜线', async (t) => {
  const { peer, file, wc, run, svn, service } = fixture(t);
  fs.writeFileSync(path.join(peer, 'a.txt'), 'peer');
  run('svn', 'commit', peer, '-m', '更新');
  assert.ok((await remoteChanges(service, wc)).includes('a.txt'));
  svn('update', 'b.txt');
  const local = await revisionInfo(service, file('b.txt'));
  assert.deepEqual([local.base, local.changed, local.relative], ['2', '1', '/b.txt']);
  const root = await revisionInfo(service, wc);
  assert.equal(root.base, '1–2');
  assert.equal(root.relative, '/');
  assert.equal((await revisionInfo(service, file('a.txt'), true)).base, '2');
  const panel = Object.assign(Object.create(SvnLogPanel.prototype), {
    svn: service,
    targetPath: wc,
    send() {}
  });
  const original = service.executeSvnCommand.bind(service);
  let calls = 0;
  service.executeSvnCommand = (args, ...rest) => {
    if (args.includes('-u')) calls++;
    return original(args, ...rest);
  };
  settings.showUncommittedChanges = false;
  await panel.load({});
  assert.equal(calls, 0);
  settings.showUncommittedChanges = true;
  await panel.load({});
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(calls, 1);
});
test('GBK 实际差异、BOM、二进制和禁用检测的编码配置', async (t) => {
  const { service, write, file, svn } = fixture(t);
  const target = file('a.txt');
  write('a.txt', iconv.encode('旧的内容\n', 'gbk'));
  svn('commit', '-m', '编码');
  write('a.txt', iconv.encode('新的内容\n', 'gbk'));
  const diff = new SvnDiffProvider(service);
  const result = await diff.getDiff(target);
  assert.match(result, /旧的内容/);
  assert.match(result, /新的内容/);
  assert.equal(decodeFile(Buffer.from('\ufeff中文'), target).text, '中文');
  assert.equal(decodeFile(Buffer.from([0, 255, 3]), target).encoding, 'binary');
  settings.enableEncodingDetection = false;
  settings.defaultFileEncoding = 'gbk';
  settings.showEncodingInfo = true;
  assert.match(await diff.getDiff(target), /编码 gbk/);
  settings.defaultFileEncoding = 'auto';
  settings.enableEncodingDetection = true;
  settings.encodingFallbacks = ['big5'];
  assert.equal(decodeFile(iconv.encode('中文', 'big5'), target).text, '中文');
});
test('同名、相同版本的只读快照相互独立，关闭后释放', () => {
  let provider, close;
  vscode.workspace.registerTextDocumentContentProvider = (_, p) => {
    provider = p;
  };
  vscode.workspace.onDidCloseTextDocument = (fn) => {
    close = fn;
  };
  const original = vscode.Uri.file;
  vscode.Uri.file = (f) => ({ with: ({ query }) => ({ toString: () => f + '?' + query }) });
  try {
    registerDiffDocuments({ subscriptions: [] });
    const handles = ['/a/x', '/b/x', '/a/x'].map((f, i) => snapshot(f, '1', Buffer.from('内容' + i)));
    assert.deepEqual(
      handles.map((uri) => provider.provideTextDocumentContent(uri)),
      ['内容0', '内容1', '内容2']
    );
    close({ uri: handles[0] });
    assert.equal(provider.provideTextDocumentContent(handles[0]), undefined);
  } finally {
    vscode.Uri.file = original;
  }
});
test('20、200 和 1000 个真实修改文件按明确清单批量读取', async (t) => {
  const { wc, write, svn, service, openCommitPanel } = fixture(t);
  const names = Array.from({ length: 1000 }, (_, i) => 'batch/a' + String(i).padStart(4, '0') + '.ts');
  names.forEach((f) => write(f, 'base\n'));
  svn('add', 'batch');
  svn('commit', '-m', '样本');
  names.forEach((f) => write(f, '修改 ' + f + '\n'));
  const panel = await openCommitPanel();
  const files = panel.changes().files;
  const provider = new SvnDiffProvider(service);
  const exec = service.executeSvnBytes.bind(service);
  for (const size of [20, 200, 1000]) {
    let calls = 0,
      peak = 0,
      running = 0;
    service.executeSvnBytes = async (args, ...rest) => {
      calls++;
      peak = Math.max(peak, ++running);
      try {
        return await exec(args, ...rest);
      } finally {
        running--;
      }
    };
    const start = Date.now();
    const diffs = await provider.collectDiffs(files.slice(0, size), wc);
    t.diagnostic(
      size + ' 个文件，SVN 调用 ' + calls + ' 次，峰值 ' + peak + '，耗时 ' + (Date.now() - start) + ' 毫秒'
    );
    assert.equal(diffs.length, size);
    assert.ok(diffs.every((v, i) => v.includes('+修改 ' + names[i])));
    assert.ok(peak <= 4);
    assert.equal(calls, Math.ceil(size / 64));
  }
});

test('日期查询在完整批次的下边界停止，不反向请求版本', async () => {
  let calls = 0;
  const svn = {
    executeSvnCommand: async () => {
      if (++calls > 1) throw new Error('已到日期下限');
      return (
        '<log>' +
        Array.from(
          { length: 50 },
          (_, i) =>
            '<logentry revision="' +
            (100 - i) +
            '"><date>' +
            new Date(2026, 11, 30, 0, 0, 48 - i).toISOString() +
            '</date></logentry>'
        ).join('') +
        '</log>'
      );
    }
  };
  const query = new HistoryQuery({ useDate: true, startDate: '2026-12-30', endDate: '2026-12-30' });
  assert.equal((await query.next(svn, 'x', '.', 49)).length, 49);
  assert.equal(query.more, false);
  assert.equal(calls, 1);
});

function branchFixture(t) {
  const context = fixture(t);
  const { svn, write } = context;
  svn('mkdir', 'trunk', 'branches', 'tags');
  svn('move', 'a.txt', 'trunk/a.txt');
  svn('move', 'b.txt', 'trunk/b.txt');
  svn('propset', 'project:note', '旧属性', 'trunk');
  svn('commit', '-m', '主干迁移');
  svn('update');
  svn('copy', 'trunk', 'branches/开发 @1@');
  write('branches/开发 @1/a.txt', '新内容');
  svn('delete', 'branches/开发 @1/b.txt@');
  write('branches/开发 @1/.env', '环境配置');
  svn('add', 'branches/开发 @1/.env@');
  svn('commit', '-m', '建立分支');
  svn('update');
  svn('propset', 'project:note', '新属性', 'branches/开发 @1@');
  svn('commit', '-m', '更新目录属性');
  svn('update');
  return context;
}

test('修订区间、内容、路径和日期可同时筛选，路径以目录边界为准', async (t) => {
  const { wc, svn, service, write } = fixture(t);
  write('app/a.txt');
  write('app2/b.txt');
  svn('add', 'app', 'app2');
  svn('commit', '-m', '初始化');
  for (const [i, name] of ['app/a.txt', 'app2/b.txt', 'app/a.txt'].entries()) {
    write(name, String(i));
    svn('commit', '-m', '更新 ' + name);
  }
  const day = new Date();
  const date = [
    day.getFullYear(),
    String(day.getMonth() + 1).padStart(2, '0'),
    String(day.getDate()).padStart(2, '0')
  ].join('-');
  const filter = {
    useDate: true,
    startDate: date,
    endDate: date,
    revision: 'r2-r4',
    path: '/app',
    content: '更新'
  };
  const find = async (f) => (await new HistoryQuery(f).next(service, wc, wc)).map((e) => e.revision);
  assert.deepEqual(await find(filter), ['3']);
  assert.deepEqual(await find({ ...filter, path: 'B.TXT', revision: 'r5,3:4' }), ['4']);
  assert.deepEqual(await find({ ...filter, endDate: '2001-01-01', startDate: '' }), []);
  assert.throws(() => new HistoryQuery({ revision: 'r0' }));
});

test('分支复制前按每次提交时的路径显示相关文件，筛选和翻页不丢失来源', async (t) => {
  const { service, file, wc } = branchFixture(t);
  const target = file('branches/开发 @1/a.txt');
  const info = await revisionInfo(service, target);
  const history = new HistoryQuery({}, info);
  const read = async (query) => {
    const entries = [];
    while (query.more) entries.push(...(await query.next(service, target, wc, 1)));
    return entries.map((entry) => [entry.revision, entry.scope]);
  };
  assert.deepEqual(await read(history), [
    ['3', '/branches/开发 @1/a.txt'],
    ['2', '/trunk/a.txt'],
    ['1', '/a.txt']
  ]);
  assert.deepEqual(await read(new HistoryQuery({ revision: '2', content: '迁移' }, info)), [
    ['2', '/trunk/a.txt']
  ]);
  assert.deepEqual(await read(new HistoryQuery({ content: '初始' }, info)), [['1', '/a.txt']]);
});

test('远端删除后仍可从工作副本基线查询历史', async (t) => {
  const { service, file, wc, run, peer } = fixture(t);
  run('svn', 'delete', path.join(peer, 'a.txt'));
  run('svn', 'commit', peer, '-m', '删除文件');
  const target = file('a.txt');
  const info = await revisionInfo(service, target);
  const find = async (filter) =>
    (await new HistoryQuery(filter, info).next(service, target, wc)).map((e) => e.revision);
  assert.deepEqual(await find({}), ['1']);
  assert.deepEqual(await find({ revision: '2:1' }), ['1']);
  assert.deepEqual(await find({ revision: '2' }), []);
  assert.deepEqual(await find({ useDate: true, endDate: '2099-12-31' }), ['1']);
  assert.deepEqual(await find({ useDate: true, startDate: '2099-12-31' }), []);
});

test('目录属性差异与分支复制时修改的文件均读取正确的历史快照', async (t) => {
  const { service, wc } = branchFixture(t);
  const info = await revisionInfo(service, wc);
  const entries = await new HistoryQuery({}, info).next(service, wc, wc);
  const panel = Object.assign(Object.create(SvnLogPanel.prototype), { svn: service, entries, info });
  const calls = [];
  const original = { ...vscode.workspace };
  const uri = vscode.Uri.file;
  const execute = vscode.commands.executeCommand;
  t.after(() => {
    vscode.workspace = original;
    vscode.Uri.file = uri;
    vscode.commands.executeCommand = execute;
  });
  let provider;
  vscode.workspace.registerTextDocumentContentProvider = (_, p) => {
    provider = p;
  };
  vscode.workspace.onDidCloseTextDocument = () => {};
  vscode.Uri.file = (f) => ({ with: ({ query }) => ({ toString: () => f + '?' + query }) });
  registerDiffDocuments({ subscriptions: [] });
  vscode.commands.executeCommand = (command, left, right) => {
    calls.push([
      command,
      provider.provideTextDocumentContent(left),
      provider.provideTextDocumentContent(right)
    ]);
  };
  settings.defaultFileEncoding = 'gbk';
  await panel.viewDiff('4', '/branches/开发 @1');
  assert.deepEqual(calls[0], ['vscode.diff', '[project:note]\n旧属性', '[project:note]\n新属性']);
  settings.defaultFileEncoding = 'auto';
  await panel.viewDiff('3', '/branches/开发 @1/a.txt');
  assert.deepEqual(calls[1], ['vscode.diff', 'base', '新内容']);
  await panel.viewDiff('3', '/branches/开发 @1');
  assert.equal(calls.length, 2);
});

test('日志页列出分支，按选中路径读取历史，切换工作副本和提交页保持入口参数', async (t) => {
  const { service, file } = branchFixture(t);
  const commands = [],
    posted = [];
  const target = file('trunk');
  const original = vscode.window.createWebviewPanel;
  const execute = vscode.commands.executeCommand;
  t.after(() => {
    panel.dispose();
    vscode.window.createWebviewPanel = original;
    vscode.commands.executeCommand = execute;
  });
  const panel = {
    visible: true,
    onDidDispose(fn) {
      this.dispose = fn;
    },
    onDidChangeViewState(fn) {
      this.changed = fn;
    },
    reveal() {
      this.visible = true;
      this.changed();
    },
    webview: {
      onDidReceiveMessage(fn) {
        panel.receive = fn;
      },
      postMessage(message) {
        posted.push(message);
      }
    }
  };
  vscode.window.createWebviewPanel = () => panel;
  vscode.commands.executeCommand = (...args) => commands.push(args);
  const open = () => SvnLogPanel.createOrShow(vscode.Uri.file(path.resolve('.')), target, service);
  await open();
  await panel.receive({ command: 'ready' });
  const last = (command) => posted.filter((m) => m.command === command).at(-1);
  const waitFor = async (ready) => {
    for (let i = 0; i < 100 && !ready(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(ready());
  };
  await panel.receive({ command: 'openChanges' });
  await panel.receive({ command: 'chooseWorkingCopy' });
  assert.deepEqual(commands, [
    ['vscode-svn.openChanges', vscode.Uri.file(target)],
    ['vscode-svn.viewLog', 'choose']
  ]);
  const scope = '/branches/开发 @1';
  await waitFor(() => last('scopes')?.paths.includes(scope));
  await panel.receive({ command: 'filterLogs', scope });
  assert.deepEqual(
    last('updateLogList').logEntries.map((e) => e.revision),
    ['4', '3', '2']
  );
  assert.equal(last('updateLogList').targetSvnRelativePath, scope);
  await panel.receive({ command: 'selectRevision', revision: '2' });
  assert.equal(last('showRevisionDetails').targetSvnRelativePath, '/trunk');
  panel.visible = false;
  posted.length = 0;
  SvnLogPanel.invalidate();
  assert.equal(posted.length, 0);
  await open();
  await waitFor(() => last('updateLogList'));
  assert.equal(last('updateLogList').targetSvnRelativePath, scope);
  await panel.receive({ command: 'filterLogs', scope: '/不存在' });
  assert.match(last('filterResult').error, /不可用/);
});

test('复制目录时同时删除的文件可分析，隐藏项和未选文件不进入模型', async (t) => {
  const { service, wc, base } = branchFixture(t);
  const info = await revisionInfo(service, wc);
  const entries = await new HistoryQuery({ revision: '3' }, info).next(service, wc, wc);
  let diff;
  const panel = Object.assign(Object.create(SvnLogPanel.prototype), {
    svn: service,
    entries,
    info,
    ai: {
      generateCommitMessage: async (text) => {
        diff = text;
        return '';
      }
    }
  });
  const dir = AiCacheService.CACHE_DIR,
    file = AiCacheService.CACHE_FILE;
  AiCacheService.CACHE_DIR = path.join(base, 'cache');
  AiCacheService.CACHE_FILE = path.join(base, 'cache', 'analysis.json');
  t.after(() => {
    AiCacheService.destroyInstance();
    AiCacheService.CACHE_DIR = dir;
    AiCacheService.CACHE_FILE = file;
  });
  await panel.analyze('3', [{ path: '/branches/开发 @1/b.txt' }, { path: '/branches/开发 @1/.env' }]);
  assert.match(diff, /-base/);
  assert.doesNotMatch(diff, /\.env|a\.txt|环境配置/);
});

test('日志页稀疏筛选分次扫描，加载更多可沿原游标找到更早提交', async () => {
  let calls = 0;
  const svn = {
    executeSvnCommand: async (args) => {
      const range = args[args.indexOf('-r') + 1];
      const high = range.startsWith('HEAD') ? 280 : Number(range.split(':')[0]);
      calls++;
      const xml = Array.from(
        { length: Math.min(51, high) },
        (_, i) =>
          '<logentry revision="' +
          (high - i) +
          '"><msg>' +
          (high - i === 1 ? '命中' : '跳过') +
          '</msg><date>2026-12-01T00:00:00Z</date></logentry>'
      );
      return '<log>' + xml.join('') + '</log>';
    }
  };
  const posted = [];
  const panel = Object.assign(Object.create(SvnLogPanel.prototype), {
    svn,
    targetPath: '/work',
    info: { cwd: '/work', relative: '/', directory: true },
    send(command, data) {
      if (command === 'updateLogList') posted.push(data);
    }
  });
  await panel.load({ content: '命中' }, false);
  assert.equal(posted[0].hasMoreLogs, true);
  assert.deepEqual(posted[0].logEntries, []);
  await panel.load();
  assert.deepEqual(
    posted[1].logEntries.map((e) => e.revision),
    ['1']
  );
  assert.equal(posted[1].hasMoreLogs, false);
  assert.equal(calls, 6);
});
