const fs = require('node:fs'),
  p = require('node:path'),
  assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright-core');
const project = process.cwd();
const { fixture, vscode, SvnAuthDialog } = require(project + '/test/fixture');
const { TemplateManager } = require(project + '/out/templateManager');
const { SvnConflictPanel } = require(project + '/out/conflictPanel');
const cleanup = [];
const { wc, service, write, openCommitPanel, base, svn, peer, run, logStorage, changes } = fixture({ after: (fn) => cleanup.push(fn) });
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
    const lastMessage = (command) => page.evaluate((command) =>
      received.filter((message) => message.command === command).at(-1), command);
    const loadCommit = async (name, panel) => {
      await load(name, panel.webview.html);
      assert.ok(await lastMessage('ready'));
      await send(panel.changes());
    };
    write('cost$2.txt', 'changed');
    write('test$&.txt', 'new');
    write('new/sub/pick.ts', '选择');
    write('new/skip.ts', '保留');
    write('a.txt', '本地变更');
    fs.writeFileSync(p.join(peer, 'a.txt'), '远端变更');
    run('svn', 'commit', peer, '-m', '制造冲突');
    svn('update', '--accept', 'postpone');
    svn('changelist', '待审核', 'cost$2.txt');
    logStorage.addLog('历史记录\n第二行', wc);
    const folder = await openCommitPanel();
    await loadCommit('folder', folder);
    assert.ok(await page.locator('.row.conflict input').isDisabled());
    await page.check('#selectAll');
    await page.click('#filter');
    await page.locator('#statuses input[aria-label="未版本控制"]').uncheck();
    await page.locator('#statuses input[aria-label="未版本控制"]').check();
    await page.selectOption('#changelist', { label: '待审核' });
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.row input:checked').count(), 1);
    assert.equal(await page.textContent('#selection'), '已选 1 / 1');
    await page.click('#history');
    await page.click('#messages button');
    assert.equal(await page.inputValue('#message'), '历史记录\n第二行');
    const apply = async (panel) => {
      await page.fill('#message', '修复查询错误\n修复筛选');
      for (const key of ['任务01', '任务02']) {
        await page.click('#prefix');
        await page.fill('#prefixInput', key);
        await page.click('#applyPrefix');
        await panel.receive(await lastMessage('savePrefix'));
      }
      assert.deepEqual(logStorage.getPrefixes(), ['任务02', '任务01']);
      await page.reload();
      await send(panel.changes());
      assert.equal(await page.inputValue('#message'), '任务02\n修复查询错误\n修复筛选');
    };
    await apply(folder);
    assert.equal(await page.inputValue('#changelist'), 'list:待审核');
    assert.equal(await page.textContent('#commitPreview pre'), 'cost$2.txt');
    await page.waitForFunction(() => received.some((m) => m.command === 'preview'));
    await folder.receive(await lastMessage('preview'));
    await send(folder.posted.at(-1));
    assert.match(await page.textContent('#diff'), /\+changed/);
    assert.equal(await page.textContent('#stats'), '+1−1');
    await page.click('.row .name');
    await page.keyboard.press('Enter');
    assert.equal((await lastMessage('open')).file, p.join(wc, 'cost$2.txt'));
    await page.keyboard.press('Space');
    assert.equal(await page.locator('.row input:checked').count(), 0);
    await page.keyboard.press('Space');
    assert.equal(await page.locator('.row input:checked').count(), 1);
    await page.keyboard.press('F5');
    await folder.receive(await lastMessage('refresh'));
    await send(folder.changes());
    assert.equal(await page.locator('.row input:checked').count(), 1);
    assert.equal(await page.inputValue('#message'), '任务02\n修复查询错误\n修复筛选');
    await page.click('#clear');
    await page.click('#filter');
    await page.click('#noSuffixes');
    assert.equal(await page.locator('.row').count(), 0);
    await page.locator('#suffixes input[aria-label=".ts"]').check();
    assert.equal(await page.locator('.row').count(), 2);
    await page.click('#allSuffixes');
    await page.keyboard.press('Escape');
    await page.fill('#search', 'pick.ts');
    await page.locator('.group input').check();
    assert.equal(await page.textContent('#commitPreview pre'), ['new', p.join('new', 'sub'), p.join('new', 'sub', 'pick.ts')].join('\n'));
    await page.keyboard.press('Control+Enter');
    const selected = await lastMessage('commit');
    assert.deepEqual(selected.files, [p.join(wc, 'new/sub/pick.ts')]);
    await folder.receive(selected);
    assert.equal(changes(), 'A   new/\nA   new/sub/\nA   new/sub/pick.ts');
    console.log('目录筛选、冲突、分组勾选、历史、差异预览、快捷键和实际提交清单通过');
    const single = await openCommitPanel(p.join(wc, 'cost$2.txt'));
    await loadCommit('single', single);
    assert.equal(await page.locator('.row input:checked').count(), 1);
    await apply(single);
    await page.click('#generate');
    assert.ok(await page.isDisabled('#generate'));
    const generate = await lastMessage('generate');
    assert.equal(generate.prefix, '任务02');
    await send({ command: 'busy', active: false });
    assert.ok(await page.isEnabled('#generate'));
    assert.equal(await page.inputValue('#message'), generate.draft);
    await page.click('#generate');
    await page.fill('#message', '生成期间的新草稿');
    await send({ ...generate, command: 'generated', message: '旧的结果' });
    await send({ command: 'busy', active: false });
    assert.equal(await page.inputValue('#message'), '生成期间的新草稿');
    await page.click('#generate');
    await send({ ...await lastMessage('generate'), command: 'generated', message: '新的结果' });
    await send({ command: 'busy', active: false });
    assert.equal(await page.inputValue('#message'), '任务02\n新的结果');
    await page.setViewportSize({ width: 330, height: 555 });
    await page.click('#commitPreview summary');
    assert.equal(await page.locator('#commitPreview pre').isVisible(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 330);
    for (const selector of ['#submit', '#message', '#files', '#compare']) {
      const box = await page.locator(selector).boundingBox();
      assert.ok(box.width > 0 && box.height > 0 && box.x >= 0 && box.x + box.width <= 330, selector);
    }
    await page.click('#target');
    assert.ok(await lastMessage('choose'));
    await page.click('#log');
    assert.ok(await lastMessage('log'));
    await page.click('#actions');
    await page.click('[data-action="ignoreLocal"]');
    assert.equal((await lastMessage('ignoreLocal')).file, p.join(wc, 'cost$2.txt'));
    await send({ ...single.changes(), files: [], undo: { unignoreLocal: p.join(wc, 'cost$2.txt') } });
    await page.click('#actions');
    await page.click('[data-action="unignoreLocal"]');
    assert.ok(await lastMessage('unignoreLocal'));
    await page.setViewportSize({ width: 1280, height: 720 });
    console.log('单文件前缀、AI 取消、草稿保护、切换工作副本、日志、忽略撤销和窄窗口通过');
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
    await require('./log-browser.cjs')({ page, load, send, wc, service });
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
