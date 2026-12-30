const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {
  SvnAuthService,
  SvnLogPanel,
  CommitLogStorage,
  AiService,
  AiCacheService,
  budgetDiff,
  settings,
  fixture,
  vscode,
  activate,
  svnEnvironment,
  HistoryQuery,
  revisionInfo
} = require('./fixture');

function context(base) {
  let state;
  return {
    subscriptions: [],
    extensionUri: vscode.Uri.file(path.resolve('.')),
    globalStorageUri: vscode.Uri.file(path.join(base, 'store')),
    secrets: {
      get: async () => state,
      store: async (k, v) => {
        state = v;
      },
      delete: async () => {
        state = undefined;
      }
    }
  };
}
test('认证仅向下继承，按完整路径、超时和显式映射返回实际存储键', async (t) => {
  const { base } = fixture(t);
  const ctx = context(base),
    auth = new SvnAuthService(ctx);
  const root = 'https://example.org/svn/a',
    child = root + '/one';
  await auth.saveCredential(root, 'A', 'a');
  await auth.saveCredential(child, 'B', 'b');
  assert.equal(await auth.getCredential(root + 'b'), undefined);
  assert.equal(await auth.getCredential('https://example.org/svn'), undefined);
  assert.equal((await auth.getCredential(child + '/sub')).serverUrl, child);
  assert.equal((await auth.getCredential(root)).username, 'A');
  assert.equal(await auth.getCredential('http://example.org/svn/a'), undefined);
  settings['authenticationConfig.serverPatterns'] = { 'https://example.org/b/**': child };
  assert.equal((await auth.getCredential('https://example.org/b/trunk')).username, 'B');
  const records = await auth.getAllCredentials();
  records[child].lastUsed = new Date(0);
  await ctx.secrets.store('', JSON.stringify(records));
  assert.equal((await auth.getCredential(child)).username, 'A');
  settings['authenticationConfig.credentialTimeout'] = 0;
  assert.equal((await auth.getCredential(child)).username, 'B');
  settings['authenticationConfig.defaultAuthPrompt'] = false;
  settings['authenticationConfig.autoSaveCredentials'] = false;
  assert.equal(auth.getDefaultAuthPrompt(), false);
  assert.equal(auth.getAutoSaveCredentials(), false);
  settings.forceUtf8Output = false;
  assert.equal(svnEnvironment().LC_ALL, process.env.LC_ALL);
});
test('认证面板刷新复用实例，测试时读取修改后的凭据', async (t) => {
  const { base } = fixture(t),
    ctx = context(base);
  const commands = {},
    panels = [];
  vscode.workspace.registerTextDocumentContentProvider = () => {};
  vscode.workspace.onDidCloseTextDocument = () => {};
  vscode.commands.registerCommand = (name, fn) => {
    commands[name] = fn;
  };
  vscode.window.createWebviewPanel = () => {
    const p = {
      webview: {
        postMessage(m) {
          p.msg = m;
        },
        onDidReceiveMessage(fn) {
          p.listener = fn;
        }
      }
    };
    panels.push(p);
    return p;
  };
  activate(ctx);
  const declared = require('../package.json').contributes.commands.map((item) => item.command);
  assert.deepEqual(Object.keys(commands).sort(), declared.sort());
  await commands['vscode-svn.manageCredentials']();
  const auth = new SvnAuthService(ctx);
  const url = 'https://example.org/svn/a';
  await auth.saveCredential(url, '最新账号', 'a');
  const panel = panels[0];
  await panel.listener({ command: 'refreshCredentials' });
  assert.equal(panels.length, 1);
  assert.match(panel.webview.html, /最新账号/);
  const original = SvnAuthService.prototype.validateCredential;
  t.after(() => {
    SvnAuthService.prototype.validateCredential = original;
  });
  SvnAuthService.prototype.validateCredential = async (key, user) => ({
    valid: key === url && user === '最新账号'
  });
  await panel.listener({ command: 'testCredential', url });
  assert.equal(panel.msg.success, true);
});
test('历史存储与工作副本隔离，只保存显式前缀，兼容旧提交历史', async (t) => {
  const { wc, base, peer, file, svn, write, openCommitPanel } = fixture(t);
  const ctx = context(base);
  const logs = new CommitLogStorage(ctx, wc, 'A');
  logs.addLog('首行\n正文', file('a.txt'));
  assert.deepEqual(logs.getPrefixes(), []);
  logs.addPrefix('工单');
  assert.equal(svn('status'), '');
  assert.deepEqual(new CommitLogStorage(ctx, wc, 'B').getLogs(), []);
  assert.deepEqual(new CommitLogStorage(ctx, peer, 'A').getPrefixes(), []);
  write(
    '.svn-logs/commit_logs.json',
    JSON.stringify([{ message: '旧记录', filePath: file('a.txt'), timestamp: 1 }])
  );
  assert.equal(new CommitLogStorage(ctx, wc, 'C').getLogs()[0].message, '旧记录');
  const panel = await openCommitPanel();
  assert.equal(panel.changes().files.length, 0);
});
test('模型、仓库、用途、范围均影响缓存，超长差异为末尾文件保留预算', () => {
  const cache = Object.create(AiCacheService.prototype);
  const key = (repo = '1', scope = ['a'], purpose = '日志') =>
    cache.generateCacheId('5', ['内容'], repo, scope, purpose);
  settings.aiModelId = 'A';
  const first = key();
  settings.aiModelId = 'B';
  assert.notEqual(first, key());
  settings.aiModelId = 'A';
  assert.notEqual(first, key('2'));
  assert.notEqual(first, key('1', ['b']));
  assert.notEqual(first, key('1', ['a'], '历史'));
  const text = budgetDiff('文件: a\n' + 'a'.repeat(60000) + '\n文件: last\n末尾修改');
  assert.ok(text.length <= 50000);
  assert.match(text, /已截断/);
  assert.match(text, /末尾修改/);
});
test('历史分析无可见文件时不调用模型，重新分析维持同一范围', async (t) => {
  const { service, wc, base } = fixture(t);
  const entries = await new HistoryQuery().next(service, wc, wc);
  const inputs = [],
    panels = [];
  const panel = Object.assign(Object.create(SvnLogPanel.prototype), {
    entries,
    svn: service,
    info: await revisionInfo(service, wc),
    ai: {
      generateCommitMessage: async (value) => {
        inputs.push(value);
        return '分析结果';
      }
    }
  });
  vscode.ViewColumn = { Beside: 2 };
  vscode.window.createWebviewPanel = () => {
    const p = {
      dispose() {},
      webview: {
        onDidReceiveMessage(fn) {
          p.listener = fn;
        }
      }
    };
    panels.push(p);
    return p;
  };
  AiCacheService.CACHE_DIR = path.join(base, 'cache');
  AiCacheService.CACHE_FILE = path.join(base, 'cache', 'records.json');
  t.after(() => AiCacheService.destroyInstance());
  settings.aiModelId = 'A';
  assert.equal(await panel.analyze('1', []), false);
  assert.equal(inputs.length, 0);
  const selected = [{ path: '/a.txt' }];
  await panel.analyze('1', selected);
  assert.match(inputs[0], /\+base/);
  assert.doesNotMatch(inputs[0], /b.txt/);
  await panel.analyze('1', selected);
  assert.equal(inputs.length, 1);
  settings.aiModelId = 'B';
  await panel.analyze('1', selected);
  assert.equal(inputs.length, 2);
  await panels[0].listener({ command: 'retry' });
  assert.equal(inputs.length, 3);
  assert.equal(inputs[0], inputs[2]);
});
test('取消和异常均恢复单文件按钮，失败不会重试提交或保存历史', async (t) => {
  const { file, write, service, openCommitPanel, saved, head } = fixture(t);
  write('a.txt', '修改内容');
  const target = file('a.txt');
  const panel = await openCommitPanel(target);
  const original = AiService.prototype.generateCommitMessage;
  t.after(() => {
    AiService.prototype.generateCommitMessage = original;
  });
  const inputs = [];
  AiService.prototype.generateCommitMessage = async (diff) => {
    inputs.push(diff);
    if (inputs.length === 2) throw new Error('模型异常');
    return '';
  };
  for (let i = 0; i < 2; i++) {
    const start = panel.posted.length;
    await panel.receive({ command: 'generate', files: [target], draft: '保留草稿', prefix: '' });
    const output = panel.posted.slice(start);
    assert.equal(output.filter((m) => m.command === 'busy').at(-1)?.active, false);
    assert.equal(
      output.some((m) => m.command === 'generated' && m.message),
      false
    );
  }
  assert.equal(inputs.length, 2);
  assert.match(inputs[0], /修改内容/);
  let calls = 0;
  service.commitFiles = async () => {
    calls++;
    throw new Error('提交失败');
  };
  await panel.receive({ command: 'commit', files: [target], message: '消息' });
  assert.equal(calls, 1);
  assert.equal(panel.closed, false);
  assert.deepEqual(saved, []);
  assert.equal(head(), 1);
});
test('自定义 API 取消会断开请求，并能正常重新生成', async (t) => {
  let abort;
  const token = {
    onCancellationRequested(fn) {
      abort = fn;
      return { dispose() {} };
    }
  };
  let calls = 0;
  const server = http.createServer((req, res) => {
    if (!calls++) {
      abort();
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: { content: '完成' } }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const config = { apiUrl: 'http://127.0.0.1:' + server.address().port, apiKey: 'local', modelId: 'mock' };
  const ai = new AiService();
  assert.equal(await ai.callAiApi('输入', config, token), '');
  assert.equal(await ai.callAiApi('输入', config, token), '完成');
});
test('内置模型遵循配置且取消时丢弃已收到的片段', async (t) => {
  fixture(t);
  settings.aiProvider = 'editor';
  settings.editorModelId = 'two';
  const selected = [];
  let cancel;
  vscode.window.withProgress = async (_, fn) =>
    fn(
      { report() {} },
      {
        onCancellationRequested(cb) {
          cancel = cb;
          return { dispose() {} };
        }
      }
    );
  vscode.lm.selectChatModels = async () =>
    ['one', 'two'].map((id) => ({
      id,
      sendRequest: async () => {
        selected.push(id);
        return {
          text: (async function* () {
            yield '片段';
            cancel();
            yield '其他内容';
          })()
        };
      }
    }));
  const ai = new AiService();
  assert.equal(await ai.generateCommitMessage('内容'), '');
  assert.deepEqual(selected, ['two']);
});

test('自定义 API 首次请求与重试都使用实际设置且可以取消', async (t) => {
  fixture(t);
  Object.assign(settings, {
    aiProvider: 'custom',
    aiApiUrl: 'http://127.0.0.1:12345/api',
    aiApiKey: 'test',
    aiModelId: '测试模型'
  });
  const ai = new AiService(),
    tokens = [],
    received = [];
  const previous = vscode.window.showErrorMessage;
  t.after(() => {
    vscode.window.showErrorMessage = previous;
  });
  vscode.window.showErrorMessage = async () => '🔄 重试';
  vscode.window.withProgress = async (options, fn) => {
    assert.equal(options.cancellable, true);
    const token = {};
    tokens.push(token);
    return fn({ report() {} }, token);
  };
  ai.callAiApi = async (prompt, config, token) => {
    assert.deepEqual(config, {
      apiUrl: settings.aiApiUrl,
      apiKey: settings.aiApiKey,
      modelId: settings.aiModelId
    });
    received.push(token);
    if (received.length === 1) throw new Error('暂时失败');
    return '重试成功';
  };
  assert.equal(await ai.generateCommitMessage('差异'), '重试成功');
  assert.equal(tokens.length, 2);
  assert.deepEqual(received, tokens);
});
test('单文件首行很长时仍能分配正文预算', () => {
  const text = budgetDiff('x'.repeat(60000) + String.fromCharCode(10) + '最后一行');
  assert.ok(text.length <= 50000);
  assert.match(text, /已截断/);
});
test('只有未保存改动时单文件面板允许保存后提交，取消后保留草稿和文档', async (t) => {
  const { file, write, openCommitPanel, head, saved } = fixture(t);
  const target = file('a.txt');
  const doc = {
    isDirty: true,
    uri: vscode.Uri.file(target),
    save: async () => {
      write('a.txt', '编辑器内的修改');
      doc.isDirty = false;
      return true;
    }
  };
  vscode.workspace.textDocuments = [doc];
  const panel = await openCommitPanel(target);
  assert.match(panel.changes().files[0].label, /未保存/);
  const submit = () => panel.receive({ command: 'commit', files: [target], message: '保存后提交' });
  await submit();
  assert.equal(head(), 1);
  assert.equal(panel.closed, false);
  assert.equal(doc.isDirty, true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'base');
  assert.deepEqual(saved, []);
  require('./fixture').answer('保存后继续');
  await submit();
  assert.equal(head(), 2);
  assert.equal(doc.isDirty, false);
  assert.deepEqual(saved, ['保存后提交']);
});

test('本机 SVN 服务按项目使用已保存账号，命令日志不包含认证参数', async (t) => {
  const { base, repo, wc } = fixture(t);
  const { SvnService, channel } = require('./fixture');
  const net = require('node:net'),
    { spawn } = require('node:child_process'),
    { once } = require('node:events');
  const ctx = context(base),
    auth = new SvnAuthService(ctx),
    pwd = 'svn-local-test';
  const oldHome = process.env.HOME,
    oldAppend = channel.appendLine,
    logs = [];
  process.env.HOME = base;
  channel.appendLine = (line) => logs.push(line);
  t.after(() => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    channel.appendLine = oldAppend;
  });
  fs.writeFileSync(
    path.join(repo, 'conf', 'svnserve.conf'),
    '[general]\nanon-access = none\nauth-access = write\npassword-db = passwd\n'
  );
  fs.writeFileSync(path.join(repo, 'conf', 'passwd'), '[users]\nworker = ' + pwd + '\n');
  const reservation = net.createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise((done) => reservation.close(done));
  const server = spawn(
    'svnserve',
    ['-d', '--foreground', '--listen-host', '127.0.0.1', '--listen-port', String(port), '-r', base],
    { stdio: 'ignore' }
  );
  const closed = once(server, 'close');
  t.after(async () => {
    server.kill();
    await closed;
  });
  const url = 'svn://127.0.0.1:' + port + '/repo';
  await auth.saveCredential(url, 'worker', pwd);
  await auth.saveCredential(url + '-other', 'unrelated', 'unused');
  settings['authenticationConfig.defaultAuthPrompt'] = false;
  const service = new SvnService(ctx);
  let ready = false;
  for (let i = 0; i < 30 && !ready; i++) {
    await new Promise((done) => setTimeout(done, 30));
    ready = (await service.operations.testConnection(url, 'worker', pwd)).success;
  }
  assert.ok(ready);
  const info = await service.executeSvnCommand(['info', '--xml', '--', url + '/a.txt'], wc);
  assert.match(info, /a[.]txt/);
  assert.ok((await service.operations.checkout(url, path.join(base, 'authenticated'))).success);
  assert.ok(logs.some((line) => line.includes('svn checkout')));
  assert.doesNotMatch(logs.join(' '), /svn-local-test|--password|--username/);
});
