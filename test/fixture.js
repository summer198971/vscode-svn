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
        settings[name] ?? manifest.contributes.configuration.properties['vscode-svn.' + name]?.default ?? fallback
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
const { SvnFilterService } = require('../out/filterService');
const modules = Object.assign(
  {},
  ...[
    'aiService',
    'commitPanel',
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
  for (const f of ['a.txt', 'b.txt', 'cost$2.txt', 'cost.txt', 'hello@2.txt', '-a a.txt', 'note.log']) write(f);
  svn('add', '--force', '.');
  svn('commit', '-m', '初始版本');
  svn('update');
  run('svn', 'checkout', pathToFileURL(repo).href, peer);
  const service = new SvnService();
  const saved = [];
  let closed = false;
  const panel = Object.assign(Object.create(SvnFolderCommitPanel.prototype), {
    _panel: {
      dispose() {
        closed = true;
      },
      webview: { postMessage() {} }
    },
    folderPath: wc,
    svnService: service,
    filterService: new SvnFilterService(),
    logStorage: { addLog: (m) => saved.push(m) },
    outputChannel: channel,
    _update: async () => panel._updateFileStatuses()
  });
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
    panel,
    saved,
    closed: () => closed,
    head: () => +run('svnlook', 'youngest', repo),
    changes: () => run('svnlook', 'changed', repo)
  };
}

module.exports = {
  ...modules,
  fixture,
  settings,
  vscode,
  messages,
  channel,
  answer(value) {
    choice = value;
  }
};
