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
  SvnLogPanel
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
  const panel = Object.assign(Object.create(SvnLogPanel.prototype), { svn: service, targetPath: wc, send() {} });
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
  const { wc, write, svn, service, panel } = fixture(t);
  const names = Array.from({ length: 1000 }, (_, i) => 'batch/a' + String(i).padStart(4, '0') + '.ts');
  names.forEach((f) => write(f, 'base\n'));
  svn('add', 'batch');
  svn('commit', '-m', '样本');
  names.forEach((f) => write(f, '修改 ' + f + '\n'));
  await panel._updateFileStatuses();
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
    const diffs = await provider.collectDiffs(panel._fileStatuses.slice(0, size), wc);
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
