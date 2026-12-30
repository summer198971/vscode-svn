import { namespace, settings } from './extensionIdentity';
import { randomBytes } from 'crypto';
import { parseXml } from './svnStatusParser';
import * as vscode from 'vscode';
import * as path from 'path';
import { SvnService } from './svnService';
import { escapeHtml, TemplateManager } from './templateManager';
import { AiService } from './aiService';
import { AiCacheService } from './aiCacheService';
import {
  HistoryQuery,
  HistoryFilter,
  LogEntry,
  LogPath,
  revisionInfo,
  remoteChanges,
  copyOrigin,
  repositoryUrl,
  listScopes,
  RevisionInfo
} from './svnHistory';
import { decodeDiff, decodeFile, mapLimited, snapshot } from './diffProvider';

export class SvnLogPanel {
  static currentPanel?: SvnLogPanel;
  private query?: HistoryQuery;
  private entries: LogEntry[] = [];
  private selected?: string;
  private info?: RevisionInfo;
  private scopes = new Set<string>();
  private metadata?: AbortController;
  private stale = false;
  private disposed = false;
  private request?: AbortController;
  private ai = new AiService();
  private loading = false;
  // AI分析时需要排除的文件扩展名
  private static readonly EXCLUDED_EXTENSIONS = [
    // 二进制文件
    '.exe',
    '.dll',
    '.so',
    '.dylib',
    '.bin',
    '.dat',
    // 图片文件
    '.jpg',
    '.jpeg',
    '.png',
    '.gif',
    '.bmp',
    '.ico',
    '.svg',
    '.webp',
    // 音视频文件
    '.mp3',
    '.mp4',
    '.avi',
    '.mov',
    '.wmv',
    '.flv',
    '.wav',
    '.ogg',
    '.flac',
    '.wma',
    // 压缩文件
    '.zip',
    '.rar',
    '.7z',
    '.tar',
    '.gz',
    '.bz2',
    // Office文档
    '.doc',
    '.docx',
    '.xls',
    '.xlsx',
    '.ppt',
    '.pptx',
    '.pdf',
    '.xlsm',
    // 其他二进制格式
    '.jar',
    '.war',
    '.ear',
    '.class',
    '.pyc',
    '.pyo',
    // 字体文件
    '.ttf',
    '.otf',
    '.woff',
    '.woff2',
    '.eot',
    // 数据库文件
    '.db',
    '.sqlite',
    '.mdb',
    '.accdb'
  ];

  // AI分析时需要排除的文件名模式
  private static readonly EXCLUDED_PATTERNS = [
    /(?:^|\/)\./, // 隐藏文件和目录
    /(?:^|\/)(?:node_modules|build|dist|target)\//i, // 依赖和构建目录
    /Thumbs\.db/, // Windows缩略图文件
    /\.log$/, // 日志文件
    /\.tmp$/, // 临时文件
    /\.temp$/ // 临时文件
  ];

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    readonly targetPath: string,
    private readonly svn: SvnService
  ) {
    panel.onDidDispose(() => {
      this.disposed = true;
      this.request?.abort();
      this.metadata?.abort();
      if (SvnLogPanel.currentPanel === this) SvnLogPanel.currentPanel = undefined;
    });
    panel.onDidChangeViewState(() => this.refreshIfVisible());
    panel.webview.onDidReceiveMessage(async (msg) => {
      try {
        switch (msg.command) {
          case 'openChanges':
            await vscode.commands.executeCommand(
              namespace + '.openChanges',
              vscode.Uri.file(this.targetPath)
            );
            break;
          case 'chooseWorkingCopy':
            await vscode.commands.executeCommand(namespace + '.viewLog', 'choose');
            break;
          case 'ready':
          case 'clearFilters':
            await this.load({});
            break;
          case 'refresh':
            await this.load(this.query?.filter || {});
            break;
          case 'filterLogs':
            await this.load(msg, !!msg.refresh);
            break;
          case 'loadMoreLogs':
            if (!this.loading && this.query?.more) await this.load();
            break;
          case 'selectRevision':
            this.select(msg.revision);
            break;
          case 'copy':
            if (this.entries.some((entry) => entry.revision === msg.revision))
              await vscode.env.clipboard.writeText(msg.revision);
            break;
          case 'viewFileDiff':
            await this.viewDiff(msg.revision, msg.path);
            break;
          case 'analyzeRevisionWithAIFiltered':
            await this.analyze(msg.revision, msg.visibleFiles || []);
            break;
        }
      } catch (error) {
        if (!this.disposed) vscode.window.showErrorMessage('日志操作失败 ' + error);
      } finally {
        if (msg.command === 'analyzeRevisionWithAIFiltered') this.send('aiAnalysisComplete', {});
      }
    });
  }

  static invalidate() {
    const current = this.currentPanel;
    if (current) {
      current.stale = true;
      current.refreshIfVisible();
    }
  }
  private refreshIfVisible() {
    if (this.stale && this.query && this.panel.visible && !this.disposed) void this.load(this.query.filter);
  }
  static async createOrShow(extensionUri: vscode.Uri, target: string, svn: SvnService) {
    const current = this.currentPanel;
    if (current && path.resolve(current.targetPath) === path.resolve(target)) {
      current.panel.reveal(current.panel.viewColumn);
      current.refreshIfVisible();
      return;
    }
    const nonce = randomBytes(16).toString('hex');
    const html = await new TemplateManager(extensionUri).loadInlineTemplate('svnLogPanel', {
      NONCE: nonce,
      TARGET_NAME: escapeHtml(path.basename(target) || target),
      TARGET_PATH: escapeHtml(target)
    });
    this.currentPanel?.panel.dispose();
    const panel = vscode.window.createWebviewPanel(
      'svnLogView',
      'SVN 日志 · ' + path.basename(target),
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] }
    );
    this.currentPanel = new SvnLogPanel(panel, target, svn);
    panel.webview.html = html.replace('<script>', '<script nonce="' + nonce + '">');
  }
  private send(command: string, data: object) {
    if (!this.disposed) this.panel.webview.postMessage({ command, ...data });
  }

  /** 工作副本信息独立于日志分页，切换筛选条件时无需重新扫描目录。 */
  private refreshMetadata(info: RevisionInfo, scope?: string) {
    this.metadata?.abort();
    const { signal } = (this.metadata = new AbortController());
    this.scopes = new Set([info.relative]);
    if (scope) this.scopes.add(scope);
    this.send('updateLocalRevision', {
      localRevision: info.base,
      changed: info.changed,
      current: info.relative
    });
    this.send('remoteChanges', { paths: [] });
    if (settings().get('showUncommittedChanges', true)) {
      remoteChanges(this.svn, this.targetPath, signal)
        .then((paths) => {
          if (!signal.aborted) this.send('remoteChanges', { paths });
        })
        .catch(() => {
          if (!signal.aborted) this.send('remoteChanges', { paths: [], error: '远端状态查询失败' });
        });
    }
    void listScopes(
      this.svn,
      info,
      (paths) => {
        if (signal.aborted) return;
        paths.forEach((item) => this.scopes.add(item));
        this.send('scopes', { paths: [...this.scopes] });
      },
      signal
    ).catch(() => {
      if (!signal.aborted) this.send('scopeWarning', {});
    });
  }
  private async load(filter?: HistoryFilter, refresh = true) {
    this.request?.abort();
    const controller = (this.request = new AbortController());
    this.loading = true;
    this.send('setLoading', { value: true, more: !filter });
    try {
      if (filter?.scope && !this.scopes.has(filter.scope))
        throw new Error('该路径不可用，请重新选择分支或清除筛选');
      if (filter && (refresh || !this.info)) {
        this.stale = false;
        const info = await revisionInfo(this.svn, this.targetPath, false, controller.signal);
        if (controller.signal.aborted) return;
        this.info = info;
        this.refreshMetadata(info, filter.scope);
      }
      const info = this.info!;
      const query = filter ? new HistoryQuery(filter, info) : this.query!;
      // 稀疏筛选一次最多扫描四批，后续仍沿同一查询游标继续。
      const entries = await query.next(this.svn, this.targetPath, info.cwd, 50, controller.signal, 4);
      if (controller.signal.aborted) return;
      if (filter) {
        this.query = query;
        this.entries = [];
        this.selected = undefined;
      }
      this.entries.push(...entries);
      const selectFirst = !this.selected;
      this.selected = this.selected || this.entries[0]?.revision;
      const f = query.filter;
      const description = [
        f.scope,
        f.revision,
        f.useDate && ([f.startDate, f.endDate].filter(Boolean).join(' 至 ') || '最近三天'),
        f.author,
        f.content,
        f.path
      ]
        .filter(Boolean)
        .join(' · ');
      const suggestions = new Set<string>();
      for (const entry of entries) {
        for (const item of entry.paths) {
          if (suggestions.size >= 500) break;
          suggestions.add(item.path);
        }
      }
      this.send('updateLogList', {
        append: !filter,
        logEntries: entries.map(({ paths, ...summary }) => summary),
        paths: [...suggestions],
        local: query.remote ? '' : info.base,
        isDirectory: query.remote || info.directory,
        targetSvnRelativePath: query.scope,
        selectedRevision: this.selected,
        hasMoreLogs: query.more,
        count: this.entries.length,
        filterDescription: description
      });
      if (selectFirst) this.select(this.selected);
    } catch (error) {
      if (!controller.signal.aborted) this.send('filterResult', { error: String(error), more: !filter });
    } finally {
      if (!controller.signal.aborted) {
        this.loading = false;
        this.send('setLoading', { value: false });
      }
    }
  }
  private select(revision?: string) {
    const details = this.entries.find((e) => e.revision === revision);
    if (revision && !details) return;
    this.selected = revision;
    this.send('showRevisionDetails', {
      details,
      targetSvnRelativePath: details?.scope || this.query?.scope,
      isDirectory: this.query?.remote || this.info?.directory
    });
  }
  private url(file: string, revision: string) {
    return repositoryUrl(this.info!.root, file) + '@' + revision;
  }
  private async readProperties(url: string) {
    const xml = parseXml(
      await this.svn.executeSvnCommand(
        ['proplist', '--xml', '--verbose', '--depth', 'empty', '--', url],
        this.info!.cwd,
        true
      )
    );
    const text = Array.from(
      xml.getElementsByTagName('property'),
      (node) => '[' + node.getAttribute('name') + ']\n' + (node.textContent || '')
    )
      .sort()
      .join('\n');
    // 属性来自 UTF-8 XML，快照据此识别编码，不套用工作区正文编码。
    return Buffer.from('\ufeff' + text);
  }
  private async viewDiff(revision: string, name: string) {
    const entry = this.entries.find((e) => e.revision === revision);
    const change = entry?.paths.find((p) => p.path === name);
    if (!entry || !change || (change.kind === 'dir' && !change.properties)) return;
    const directory = change.kind === 'dir';
    const added = change.action === 'A' && !change.source;
    const origin = !added && copyOrigin(entry.paths, name);
    const prev = origin ? origin.revision : String(Number(revision) - 1);
    const read = (file: string, rev: string) => {
      const url = this.url(file, rev);
      return directory ? this.readProperties(url) : this.svn.getFileContent(url, this.info!.cwd);
    };
    const [left, right] = await Promise.all([
      added ? Buffer.alloc(0) : read(origin ? origin.path : name, prev),
      change.action === 'D' ? Buffer.alloc(0) : read(name, revision)
    ]);
    await vscode.commands.executeCommand(
      'vscode.diff',
      snapshot(origin ? origin.path : name, prev, left),
      snapshot(name, revision, right),
      (directory ? '属性 · ' : '') +
        name +
        ' · ' +
        (added ? '新增' : 'r' + prev) +
        ' ↔ ' +
        (change.action === 'D' ? '删除于 ' : '') +
        'r' +
        revision,
      { preview: true, viewColumn: vscode.ViewColumn.Beside }
    );
  }
  private async analyze(
    revision: string,
    files: LogPath[],
    force = false,
    original?: LogEntry
  ): Promise<boolean> {
    const entry = original || this.entries.find((e) => e.revision === revision);
    if (!entry) return false;
    const scope = new Set(files.map((f) => f.path));
    const selected = entry.paths.filter(
      (f) => scope.has(f.path) && f.kind !== 'dir' && !this._shouldExcludeFromAIAnalysis(f.path)
    );
    if (!selected.length) {
      vscode.window.showInformationMessage('当前范围没有可分析的文本文件');
      return false;
    }
    const diffs = await mapLimited(selected, async (file) => {
      // 分支复制时已删除的子文件在目标分支中从未存在，须从复制源生成删除差异。
      const deleted = file.action === 'D' && copyOrigin(entry.paths, file.path);
      if (deleted) {
        const bytes = await this.svn.getFileContent(this.url(deleted.path, deleted.revision), this.info!.cwd);
        const originalText = decodeFile(bytes, file.path).text;
        return '文件: ' + file.path + ' (D)\n' + originalText.replace(/^/gm, '-');
      }
      const peg = file.action === 'D' ? String(+revision - 1) : revision;
      const bytes = await this.svn.executeSvnBytes(
        ['diff', '--internal-diff', '-c', revision, '--', this.url(file.path, peg)],
        this.info!.cwd
      );
      return (
        '文件: ' +
        file.path +
        ' (' +
        file.action +
        ')\n' +
        (decodeDiff(bytes, file.path).text || '[仅文件名，无文本差异]')
      );
    });
    const cache = AiCacheService.getInstance();
    const config = settings();
    const canCache =
      config.get<string>('aiProvider', 'custom') === 'editor'
        ? !!config.get('editorModelId')
        : !!config.get('aiModelId');
    const id = cache.generateCacheId(
      revision,
      diffs,
      this.info!.uuid,
      selected.map((f) => f.path)
    );
    const hit = !force && canCache ? cache.getCachedAnalysisWithDetails(id) : null;
    const result = hit?.result || (await this.ai.generateCommitMessage(diffs.join('\n\n'), true));
    if (!result.trim()) return false;
    if (!hit && canCache) cache.cacheAnalysis(id, revision, diffs, result);
    const panel = vscode.window.createWebviewPanel(
      'svnAIAnalysis',
      'AI 分析 · r' + revision,
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] }
    );
    const analyzed = new Set(selected);
    const excludedFiles = entry.paths.filter((f) => !analyzed.has(f)).map((f) => f.path);
    panel.webview.html = this._getAIAnalysisHtml(
      revision,
      entry,
      result,
      !!hit,
      hit?.cacheDate,
      excludedFiles,
      selected
    );
    panel.webview.onDidReceiveMessage(async (msg) => {
      if (msg.command === 'copy') return vscode.env.clipboard.writeText(result);
      if (msg.command === 'retry') {
        try {
          if (await this.analyze(revision, selected, true, entry)) {
            panel.dispose();
            return;
          }
        } catch (error) {
          vscode.window.showErrorMessage('重新分析失败 ' + error);
        }
        panel.webview.postMessage({ command: 'enableRefreshButton' });
      }
    });
    return true;
  }
  private _getAIAnalysisHtml(
    revision: string,
    logEntry: LogEntry,
    analysisResult: string,
    fromCache: boolean,
    cacheDate?: string,
    excluded: string[] = [],
    analyzedFiles?: LogPath[]
  ): string {
    const nonce = randomBytes(16).toString('hex');
    const status = fromCache ? '缓存于 ' + (cacheDate || '未知时间') : '实时分析';
    const files = analyzedFiles || [];
    const details = (label: string, list: string[]) =>
      !list.length
        ? ''
        : '<details><summary>' +
          label +
          ' ' +
          list.length +
          ' 项</summary><pre>' +
          escapeHtml(list.join('\n')) +
          '</pre></details>';
    return `<!doctype html>
      <html lang="zh-CN">
      <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'">
        <title>AI 分析 · r${revision}</title>
        <style>
          body { color: var(--vscode-foreground); background: var(--vscode-editor-background); font: var(--vscode-font-size, 13px) var(--vscode-font-family, sans-serif); line-height: 1.6; padding: 14px 18px; }
          h1 { font-size: 1.35em; margin: 0; }
          header, nav { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
          header { justify-content: space-between; }
          small, summary { color: var(--vscode-descriptionForeground); }
          summary { cursor: pointer; }
          pre, article { white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; margin: 8px 0; }
          pre { padding: 6px 10px; background: var(--vscode-textCodeBlock-background); }
          nav { border-top: 1px solid var(--vscode-panel-border); padding-top: 12px; margin-top: 12px; }
          button { color: var(--vscode-button-foreground); background: var(--vscode-button-background); font: inherit; border: 0; border-radius: 4px; padding: 3px 10px; cursor: pointer; }
          button:enabled:hover { background: var(--vscode-button-hoverBackground); }
          button:disabled { opacity: .6; cursor: default; }
          #retry { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
        </style>
      </head>
      <body>
        <header><h1>AI 分析 · r${revision}</h1><small>${escapeHtml(status)}</small></header>
        <small>${escapeHtml(logEntry.author || '未知用户')} · ${new Date(logEntry.date).toLocaleString('zh-CN')} · 共 ${logEntry.paths.length} 项变更</small>
        <pre>${escapeHtml(logEntry.message || '无提交说明')}</pre>
        ${details(
          '实际分析',
          files.map((file) => file.path)
        )}
        ${details('未分析', excluded)}
        <nav><button id="copy">复制分析结果</button><button id="retry">重新分析</button></nav>
        <article>${escapeHtml(analysisResult)}</article>
        <script nonce="${nonce}">
          const bridge = acquireVsCodeApi();
          const retry = document.getElementById('retry');
          document.getElementById('copy').onclick = () => bridge.postMessage({ command: 'copy' });
          retry.onclick = () => {
            retry.disabled = true;
            bridge.postMessage({ command: 'retry' });
          };
          window.addEventListener('message', ({ data }) => {
            if (data.command === 'enableRefreshButton') retry.disabled = false;
          });
        </script>
      </body></html>`;
  }

  private _shouldExcludeFromAIAnalysis(filePath: string) {
    return (
      SvnLogPanel.EXCLUDED_EXTENSIONS.includes(path.extname(filePath).toLowerCase()) ||
      SvnLogPanel.EXCLUDED_PATTERNS.some((pattern) => pattern.test(filePath))
    );
  }
}
