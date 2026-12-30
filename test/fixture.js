const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const Module = require('node:module');
const manifest = require('../package.json');
const messages = [],
  settings = {};
let choice;
const channel = { show() {}, clear() {}, appendLine() {}, dispose() {} };
const vscode = {
  commands: {},
  RelativePattern: class {
    constructor(base, pattern) {
      this.baseUri = base;
      this.pattern = pattern;
    }
  },
  ViewColumn: { One: 1, Beside: 2 },
  lm: {},
  ProgressLocation: { Notification: 1 },
  LanguageModelChatMessage: { User: (prompt) => prompt },
  CancellationTokenSource: class {
    constructor() {
      this.control = new AbortController();
      const signal = this.control.signal;
      this.token = {
        get isCancellationRequested() {
          return signal.aborted;
        },
        onCancellationRequested: (fn) => signal.addEventListener('abort', fn)
      };
    }
    cancel() {
      this.control.abort();
    }
    dispose() {}
  },
  window: {
    createOutputChannel: () => channel,
    showWarningMessage: async (text) => {
      messages.push(text);
      return Array.isArray(choice) ? choice.shift() : choice;
    },
    showErrorMessage: async (text) => {
      messages.push(text);
    },
    showInformationMessage: async (text) => {
      messages.push(text);
      return Array.isArray(choice) ? choice.shift() : choice;
    }
  },
  workspace: {
    getConfiguration: () => ({
      get: (name, fallback) =>
        settings[name] ??
        manifest.contributes.configuration.properties['vscode-svn.' + name]?.default ??
        fallback
    }),
    textDocuments: [],
    fs: { stat: async (u) => ({ type: fs.statSync(u.fsPath).isDirectory() ? 2 : 1 }) }
  },
  Uri: { file: (fsPath) => ({ scheme: 'file', fsPath }) },
  FileType: { Directory: 2, File: 1 }
};
const load = Module._load;
Module._load = function (name, ...args) {
  return name === 'vscode' ? vscode : load.call(this, name, ...args);
};
const { SvnService } = require('../out/svnService');
const { SvnFolderCommitPanel } = require('../out/folderCommitPanel');
const modules = Object.assign(
  {},
  ...[
    'aiService',
    'svnAuthService',
    'svnLogPanel',
    'aiCacheService',
    'svnHistory',
    'diffProvider',
    'commitLogStorage',
    'svnStatusParser',
    'svnRunner',
    'svnAuthDialog',
    'svnService',
    'extension'
  ].map((name) => require('../out/' + name))
);
Module._load = load;

function fixture(t) {
  choice = '取消';
  messages.length = 0;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'svn-case-'));
  t.after(() => {
    fs.rmSync(base, { recursive: true, force: true });
    vscode.workspace.textDocuments = [];
    for (const k in settings) delete settings[k];
  });
  const wc = path.join(base, '工作区 @'),
    repo = path.join(base, 'repo'),
    peer = path.join(base, 'peer');
  const run = (prog, ...args) => cp.execFileSync(prog, args, { cwd: base, encoding: 'utf8' }).trimEnd();
  const svn = (...args) => cp.execFileSync('svn', args, { cwd: wc, encoding: 'utf8' }).trimEnd();
  const file = (f) => path.join(wc, f);
  const write = (f, v = 'base') => {
    fs.mkdirSync(path.dirname(file(f)), { recursive: true });
    fs.writeFileSync(file(f), v);
  };
  run('svnadmin', 'create', repo);
  run('svn', 'checkout', pathToFileURL(repo).href, wc);
  for (const f of ['a.txt', 'b.txt', 'cost$2.txt', 'cost.txt', 'hello@2.txt', '-a a.txt', 'note.log'])
    write(f);
  svn('add', '--force', '.');
  svn('commit', '-m', '初始版本');
  svn('update');
  run('svn', 'checkout', pathToFileURL(repo).href, peer);
  const service = new SvnService();
  const saved = [];
  const logStorage = new modules.CommitLogStorage({ globalStoragePath: base }, wc, '测试仓库');
  const addLog = logStorage.addLog.bind(logStorage);
  logStorage.addLog = (message, target) => {
    saved.push(message);
    addLog(message, target);
  };
  const panels = new Map();
  t.after(() => {
    for (const panel of panels.values()) panel.dispose();
  });
  async function openCommitPanel(singleFile, folder = singleFile ? path.dirname(singleFile) : wc) {
    const original = vscode.window.createWebviewPanel;
    const target = singleFile ?? folder;
    let created = false;
    vscode.window.createWebviewPanel = () => {
      let onDispose;
      const posted = [];
      const panel = {
        posted,
        closed: false,
        reveal() {},
        onDidDispose(fn) {
          onDispose = fn;
        },
        dispose() {
          if (panel.closed) return;
          panel.closed = true;
          panels.delete(target);
          onDispose();
        },
        webview: {
          onDidReceiveMessage(fn) {
            panel.receive = fn;
          },
          postMessage(message) {
            posted.push(message);
          }
        },
        changes: () => posted.filter((m) => m.command === 'changes').at(-1)
      };
      panels.set(target, panel);
      created = true;
      return panel;
    };
    try {
      await SvnFolderCommitPanel.createOrShow(
        vscode.Uri.file(path.join(__dirname, '..')),
        folder,
        service,
        new modules.SvnDiffProvider(service),
        logStorage,
        singleFile
      );
      const panel = panels.get(target);
      if (created) await panel.receive({ command: 'ready' });
      return panel;
    } finally {
      vscode.window.createWebviewPanel = original;
    }
  }
  return {
    wc,
    base,
    repo,
    file,
    write,
    svn,
    run,
    service,
    peer,
    openCommitPanel,
    logStorage,
    saved,
    head: () => +run('svnlook', 'youngest', repo),
    changes: () => run('svnlook', 'changed', repo)
  };
}

module.exports = {
  ...modules,
  SvnFolderCommitPanel,
  fixture,
  settings,
  vscode,
  messages,
  channel,
  answer(value) {
    choice = value;
  }
};
