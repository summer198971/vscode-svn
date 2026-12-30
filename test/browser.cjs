const fs = require('node:fs'),
  p = require('node:path'),
  assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const project = process.cwd();
const { fixture, vscode, SvnCommitPanel, SvnAuthDialog } = require(project + '/test/fixture');
const { TemplateManager } = require(project + '/out/templateManager');
const { SvnConflictPanel } = require(project + '/out/conflictPanel');
const cleanup = [];
const { wc, service, write, panel, base } = fixture({ after: (fn) => cleanup.push(fn) });
(async () => {
  let browser;
  try {
    browser = await chromium.launch({
      executablePath: process.env.CHROME_PATH,
      channel: process.env.CHROME_PATH ? undefined : 'chrome',
      headless: true,
      args: ['--disable-dev-shm-usage']
    });
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    let errors = [];
    page.on('pageerror', (e) => {
      errors.push(e.message);
      console.error(e);
    });
    await page.addInitScript(() => {
      window.received = [];
      window.acquireVsCodeApi = () => ({
        postMessage: (m) => received.push(m),
        getState: () => JSON.parse(sessionStorage.state || 'null'),
        setState: (s) => {
          sessionStorage.state = JSON.stringify(s);
        }
      });
    });
    const manager = new TemplateManager(vscode.Uri.file(project));
    const send = (data) =>
      page.evaluate((data) => window.dispatchEvent(new MessageEvent('message', { data })), data);
    async function load(name, html) {
      const f = p.join(base, name + '.html');
      fs.writeFileSync(f, html);
      await page.goto(pathToFileURL(f).href);
      await page.evaluate(() => sessionStorage.clear());
      await page.reload();
    }
    const storage = { getLogs: () => [], getPrefixes: () => [], getLatestPrefix: () => '' };
    Object.assign(panel, { templateManager: manager, logStorage: storage });
    write('cost$2.txt', 'changed');
    write('test$&.txt', 'new');
    await panel._updateFileStatuses();
    panel._fileStatuses.push({ type: 'conflict', status: '冲突', path: wc + '/x', displayName: 'x' });
    await load('folder', await panel._getHtmlForWebview());
    assert.equal(await page.locator('.status-conflict:visible').count(), 1);
    assert.ok(await page.locator('.status-conflict input').isDisabled());
    await page.check('#selectAll');
    await page.uncheck('#unversioned-checkbox');
    await page.check('#unversioned-checkbox');
    assert.equal(await page.locator('.file-checkbox:checked').count(), 1);
    assert.equal(await page.textContent('#selectedCount'), '已选 1 项');
    const apply = async (input, prefix, btn) => {
      await page.fill(input, '修复查询错误\n修复筛选');
      for (const key of ['任务01', '任务02']) {
        await page.fill(prefix, key);
        await page.click(btn);
      }
      assert.equal(await page.inputValue(input), '任务02\n修复查询错误\n修复筛选');
      await page.reload();
      assert.equal(await page.inputValue(input), '任务02\n修复查询错误\n修复筛选');
    };
    await apply('#commitMessage', '#prefixInput', '#applyPrefixButton');
    assert.equal(await page.textContent('#commitPreview pre'), 'cost$2.txt');
    await page.click('#submitButton');
    assert.equal((await page.evaluate(() => received.at(-1))).files[0], p.join(wc, 'cost$2.txt'));
    console.log('文件夹筛选、计数、提交路径和多行草稿通过');
    const single = Object.assign(Object.create(SvnCommitPanel.prototype), {
      logStorage: storage,
      filePath: wc + '/a.txt',
      hasChanges: true,
      diffContent: 'diff'
    });
    await load('single', single.getHtmlForWebview('已修改'));
    await apply('#commit-message', '#prefix-input', '#apply-prefix-button');
    await page.click('#generate-message-button');
    assert.ok(await page.isDisabled('#generate-message-button'));
    await send({ command: 'generationEnded' });
    assert.ok(await page.isEnabled('#generate-message-button'));
    assert.match(await page.inputValue('#commit-message'), /修复查询错误/);
    console.log('单文件前缀、AI 取消和按钮恢复通过');
    const webview = { asWebviewUri: (u) => u.fsPath, cspSource: 'file:' };
    const conflict = Object.assign(Object.create(SvnConflictPanel.prototype), {
      folderPath: wc,
      templateManager: manager,
      _conflictFiles: [{ displayName: "a'b", path: "a'b", conflictType: 'text' }]
    });
    await load('conflict', await conflict._getHtmlForWebview(webview, 'list'));
    await page.getByText('保留当前合并结果', { exact: true }).click();
    assert.deepEqual(await page.evaluate(() => received.at(-1)), { command: 'markResolved', filePath: "a'b" });
    console.log('手工保留按钮消息通过');
    const entry = {
      message: '修改',
      author: '开发',
      date: '2026-12-30',
      revision: '10',
      paths: [
        { path: '/first/f', action: 'A' },
        { path: '/first2/g', action: 'M' }
      ]
    };
    await load('log', await manager.loadInlineTemplate('svnLogPanel', { TARGET_NAME: '根目录' }));
    assert.equal((await page.evaluate(() => received.at(-1))).command, 'ready');
    for (const [base, count] of [
      ['/', 2],
      ['/first', 1],
      ['/no', 0]
    ]) {
      await send({
        command: 'updateLogList',
        logEntries: [entry],
        hasMoreLogs: false,
        selectedRevision: '10',
        targetSvnRelativePath: base,
        isDirectory: true
      });
      await send({
        command: 'showRevisionDetails',
        details: entry,
        targetSvnRelativePath: base,
        isDirectory: true
      });
      assert.equal(await page.locator('.path-item:visible').count(), count);
      assert.equal(await page.locator('#loadMoreButton').count(), 0);
      assert.equal(await page.isDisabled('#aiAnalysisButton'), !count);
      if (count) {
        await page.click('#aiAnalysisButton');
        assert.equal((await page.evaluate(() => received.at(-1))).visibleFiles.length, count);
      }
    }
    console.log('日志根目录、同名前缀、零范围、分页按钮通过');
    await load(
      'auth',
      SvnAuthDialog.getAuthManagementHtml({ abc: { username: 'account', lastUsed: Date.now() } })
    );
    await page.getByText('测试', { exact: true }).click();
    await send({ command: 'testResult', url: 'abc', message: '测试完成' });
    assert.match(await page.textContent('[role=status]'), /测试完成/);
    assert.deepEqual(errors, []);
    console.log('认证结果和浏览器脚本通过');
  } finally {
    await browser?.close();
    cleanup.forEach((fn) => fn());
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
