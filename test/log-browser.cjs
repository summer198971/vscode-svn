const assert = require('node:assert/strict');
const { vscode, SvnLogPanel } = require('./fixture');

module.exports = async function checkLog({ page, load, send, wc, service }) {
  const original = vscode.window.createWebviewPanel;
  const panel = {
    onDidDispose(fn) {
      this.dispose = fn;
    },
    onDidChangeViewState() {},
    webview: { onDidReceiveMessage() {} }
  };
  try {
    vscode.window.createWebviewPanel = () => panel;
    await SvnLogPanel.createOrShow(vscode.Uri.file(process.cwd()), wc, service);
    await load('log', panel.webview.html);
  } finally {
    vscode.window.createWebviewPanel = original;
    panel.dispose?.();
  }
  const last = () => page.evaluate(() => received.at(-1));
  assert.equal((await last()).command, 'ready');
  await page.click('#target');
  assert.equal((await last()).command, 'chooseWorkingCopy');
  await page.click('#commit');
  assert.equal((await last()).command, 'openChanges');
  const entry = {
    message: '修改\n完整内容',
    author: '开发',
    date: '2026-12-30T03:30:00Z',
    revision: '10',
    paths: [
      { path: '/first/f', action: 'A' },
      { path: '/first2/g', action: 'M' }
    ]
  };
  const list = (base, hasMoreLogs = false) =>
    send({
      command: 'updateLogList',
      logEntries: [entry],
      hasMoreLogs,
      count: 1,
      selectedRevision: '10',
      targetSvnRelativePath: base,
      isDirectory: true
    });
  const details = (base, item = entry, isDirectory = true) =>
    send({
      command: 'showRevisionDetails',
      details: item,
      targetSvnRelativePath: base,
      isDirectory
    });
  await send({ command: 'updateLocalRevision', localRevision: '1–2', changed: '1', current: '/first' });
  await send({ command: 'remoteChanges', paths: ['cost$2.txt'] });
  assert.match(await page.textContent('#localRevisionNumber'), /基线 r1–2.*最后修改 r1/);
  await page.click('#remoteChanges summary');
  assert.equal(await page.textContent('#remoteChanges pre'), 'cost$2.txt');
  await page.click('#remoteChanges summary');
  for (const [base, count] of [
    ['/', 2],
    ['/first', 1],
    ['/no', 0]
  ]) {
    await list(base);
    await details(base);
    assert.equal(await page.locator('.path-item:visible').count(), count);
    assert.equal(await page.isVisible('#more'), false);
    assert.equal(await page.isDisabled('#aiAnalysisButton'), !count);
    if (count) {
      await page.click('#aiAnalysisButton');
      assert.equal((await last()).visibleFiles.length, count);
      assert.equal(await page.isDisabled('#aiAnalysisButton'), true);
      await send({ command: 'aiAnalysisComplete' });
    }
  }
  await list('/first', true);
  await details('/first/f', entry, false);
  assert.equal(await page.locator('.path-item:visible').count(), 1);
  await page.uncheck('#related');
  assert.equal(await page.locator('.path-item:visible').count(), 2);
  await page.check('#related');
  await page.click('#copy');
  assert.deepEqual(await last(), { command: 'copy', revision: '10' });
  await page.click('#more');
  assert.equal((await last()).command, 'loadMoreLogs');
  await send({
    command: 'updateLogList',
    append: true,
    logEntries: [{ ...entry, revision: '9' }],
    count: 2,
    hasMoreLogs: false
  });
  assert.equal(await page.locator('.revision').count(), 2);
  await page.locator('.revision').first().press('ArrowDown');
  assert.deepEqual(await last(), { command: 'selectRevision', revision: '9' });
  await details('/first', {
    ...entry,
    revision: '9',
    paths: [{ path: '/first', kind: 'dir', properties: true, action: 'M' }]
  });
  assert.equal(await page.isDisabled('#aiAnalysisButton'), true);
  await page.locator('.path-item').press('Enter');
  assert.deepEqual(await last(), { command: 'viewFileDiff', revision: '9', path: '/first' });
  await send({ command: 'scopes', paths: ['/first', '/branches/开发'] });
  await page.click('[data-filter=branch]');
  await page.fill('#branchSearch', '开发');
  await page.press('#branchSearch', 'Enter');
  assert.equal((await last()).scope, '/branches/开发');
  await page.fill('#search', '修复');
  for (const [filter, id, value] of [
    ['user', 'author', '张'],
    ['file', 'path', '/app'],
    ['version', 'revision', 'r1:9']
  ]) {
    await page.click('[data-filter=' + filter + ']');
    await page.fill('#' + id, value);
    await page.click('#popup .primary');
  }
  await page.click('[data-filter=date]');
  await page.fill('#start', '2026-12-29');
  await page.fill('#end', '2026-12-30');
  await page.click('#popup .primary');
  assert.deepEqual(await last(), {
    command: 'filterLogs',
    refresh: false,
    scope: '/branches/开发',
    content: '修复',
    revision: 'r1:9',
    path: '/app',
    author: '张',
    startDate: '2026-12-29',
    endDate: '2026-12-30',
    useDate: true
  });
  await page.click('#clear');
  assert.equal((await last()).scope, '');
  await page.fill('#search', 'r10-15,3');
  await page.press('#search', 'Enter');
  assert.equal((await last()).revision, 'r10-15,3');
  assert.equal((await last()).content, '');
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 360, height: 600 });
  await page.click('[data-filter=branch]');
  assert.ok(await page.isVisible('#branches'));
  await page.press('#branchSearch', 'Escape');
  assert.equal(await page.isVisible('#branches'), false);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.setViewportSize(viewport);
  const report = Object.create(SvnLogPanel.prototype);
  for (const cached of [false, true]) {
    await load('analysis', report._getAIAnalysisHtml('10', entry, '正文 <改动>', cached, '2026-12-30'));
    await page.getByRole('button', { name: /复制分析结果/ }).click();
    assert.equal((await last()).command, 'copy');
    const retry = page.getByRole('button', { name: /重新分析/ });
    await retry.click();
    assert.equal((await last()).command, 'retry');
    assert.ok(await retry.isDisabled());
    await send({ command: 'enableRefreshButton' });
    assert.ok(await retry.isEnabled());
    assert.ok(await page.getByText('正文 <改动>').isVisible());
  }
  console.log('日志时间线、相关路径、分支、组合筛选、目录属性、AI 范围和窄窗口通过');
};
