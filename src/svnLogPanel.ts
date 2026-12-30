import { settings } from './extensionIdentity';
import * as vscode from 'vscode';
import * as path from 'path';
import { SvnService } from './svnService';
import { escapeHtml, TemplateManager } from './templateManager';
import { AiService } from './aiService';
import { AiCacheService } from './aiCacheService';
import { HistoryQuery, HistoryFilter, LogEntry, LogPath, revisionInfo, remoteChanges } from './svnHistory';
import { decodeDiff, mapLimited, snapshot } from './diffProvider';

export class SvnLogPanel {
  static currentPanel?: SvnLogPanel;
  private query?: HistoryQuery;
  private entries: LogEntry[] = [];
  private selected?: string;
  private info?: Awaited<ReturnType<typeof revisionInfo>>;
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
    /^\./, // 隐藏文件
    /node_modules/, // Node.js依赖
    /\.git/, // Git文件
    /\.svn/, // SVN文件
    /build\//, // 构建目录
    /dist\//, // 分发目录
    /target\//, // Maven目标目录
    /\.idea\//, // IntelliJ IDEA配置
    /\.vscode\//, // VSCode配置
    /\.DS_Store/, // macOS系统文件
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
      this.request?.abort();
      if (SvnLogPanel.currentPanel === this) SvnLogPanel.currentPanel = undefined;
    });
    panel.webview.onDidReceiveMessage(async (msg) => {
      try {
        switch (msg.command) {
          case 'ready':
          case 'clearFilters':
            await this.load({});
            break;
          case 'refresh':
            await this.load(this.query?.filter || {});
            break;
          case 'filterLogs':
            await this.load(msg);
            break;
          case 'loadMoreLogs':
            if (!this.loading && this.query?.more) await this.load();
            break;
          case 'selectRevision':
            this.select(msg.revision);
            break;
          case 'viewFileDiff':
            await this.viewDiff(msg.revision, msg.path);
            break;
          case 'analyzeRevisionWithAIFiltered':
            await this.analyze(msg.revision, msg.visibleFiles || []);
            break;
        }
      } catch (error) {
        this.send('filterResult', { error: String(error) });
        vscode.window.showErrorMessage('日志操作失败 ' + error);
      } finally {
        if (msg.command === 'analyzeRevisionWithAIFiltered') this.send('aiAnalysisComplete', {});
      }
    });
  }
  static async createOrShow(extensionUri: vscode.Uri, target: string, svn: SvnService) {
    const html = await new TemplateManager(extensionUri).loadInlineTemplate('svnLogPanel', {
      TARGET_NAME: escapeHtml(path.basename(target))
    });
    this.currentPanel?.panel.dispose();
    const panel = vscode.window.createWebviewPanel(
      'svnLogView',
      'SVN 日志 · ' + path.basename(target),
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    this.currentPanel = new SvnLogPanel(panel, target, svn);
    panel.webview.html = html;
  }
  private send(command: string, data: object) {
    this.panel.webview.postMessage({ command, ...data });
  }
  private async load(filter?: HistoryFilter) {
    this.request?.abort();
    const controller = (this.request = new AbortController());
    this.loading = true;
    this.send('setLoading', { value: true });
    try {
      const query = filter ? new HistoryQuery(filter) : this.query!;
      const info = filter || !this.info ? await revisionInfo(this.svn, this.targetPath) : this.info;
      if (controller.signal.aborted) return;
      const entries = await query.next(this.svn, this.targetPath, info.cwd, 50, controller.signal);
      if (controller.signal.aborted) return;
      if (filter) {
        this.info = info;
        this.query = query;
        this.entries = [];
        this.selected = undefined;
        this.send('updateLocalRevision', { localRevision: info.base, changed: info.changed });
        this.send('remoteChanges', { paths: [] });
        if (settings().get('showUncommittedChanges', true)) {
          remoteChanges(this.svn, this.targetPath)
            .then((paths) => {
              if (this.query === query) this.send('remoteChanges', { paths });
            })
            .catch(() => {
              if (this.query === query) this.send('remoteChanges', { paths: ['远端状态查询失败'] });
            });
        }
      }
      this.entries.push(...entries);
      this.selected = this.selected || this.entries[0]?.revision;
      const f = query.filter;
      const description = [
        f.useDate ? [f.startDate, f.endDate].filter(Boolean).join(' 至 ') || '最近三天' : f.revision,
        f.author,
        f.content
      ]
        .filter(Boolean)
        .join(' · ');
      this.send('updateLogList', {
        logEntries: this.entries.map(({ paths, ...summary }) => summary),
        isDirectory: info.directory,
        targetSvnRelativePath: info.relative,
        selectedRevision: this.selected,
        hasMoreLogs: query.more
      });
      this.send('updateLogCount', {
        count: this.entries.length,
        isFiltered: !!description,
        filterDescription: description,
        hasMoreLogs: query.more
      });
      this.send('filterResult', { count: this.entries.length });
      if (filter) this.select(this.selected);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      if (!controller.signal.aborted) {
        this.loading = false;
        this.send('setLoading', { value: false });
      }
    }
  }
  private select(revision?: string) {
    this.selected = revision;
    this.send('showRevisionDetails', {
      details: this.entries.find((e) => e.revision === revision),
      targetSvnRelativePath: this.info?.relative,
      isDirectory: this.info?.directory
    });
  }
  private url(file: string, revision: string) {
    return this.info!.root.replace(/\/$/, '') + file.split('/').map(encodeURIComponent).join('/') + '@' + revision;
  }
  private async viewDiff(revision: string, name: string) {
    const entry = this.entries.find((e) => e.revision === revision)?.paths.find((p) => p.path === name);
    if (!entry || entry.kind === 'dir') return;
    const prev = entry.sourceRevision || String(Number(revision) - 1);
    const read = (file: string, rev: string) => this.svn.getFileContent(this.url(file, rev), this.info!.cwd);
    const [left, right] = await Promise.all([
      entry.action === 'A' && !entry.source ? Buffer.alloc(0) : read(entry.source || name, prev),
      entry.action === 'D' ? Buffer.alloc(0) : read(name, revision)
    ]);
    await vscode.commands.executeCommand(
      'vscode.diff',
      snapshot(name, prev, left),
      snapshot(name, revision, right),
      name + ' · r' + prev + ' ↔ r' + revision
    );
  }
  private async analyze(revision: string, files: LogPath[], force = false, original?: LogEntry): Promise<boolean> {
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
      const peg = file.action === 'D' ? String(+revision - 1) : revision;
      const bytes = await this.svn.executeSvnBytes(
        ['diff', '-c', revision, '--', this.url(file.path, peg)],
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
      { enableScripts: true, retainContextWhenHidden: true }
    );
    const excludedFiles = entry.paths.filter((f) => !selected.includes(f)).map((f) => f.path);
    panel.webview.html = this._getAIAnalysisHtml(
      revision,
      entry,
      result,
      !!hit,
      hit?.cacheDate,
      { totalFiles: entry.paths.length, analyzedFiles: selected.length, excludedFiles },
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
    filterInfo?: { totalFiles: number; analyzedFiles: number; excludedFiles: string[] },
    analyzedFiles?: LogPath[]
  ): string {
    // 转义HTML特殊字符
    const escapeHtml = (text: string) => {
      return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    };

    const escapedAnalysis = escapeHtml(analysisResult);
    const escapedMessage = escapeHtml(logEntry.message);

    return `<!DOCTYPE html>
        <html lang="zh-CN">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
            <title>AI分析: 修订版本 ${revision}</title>
            <style>
                body {
                    font-family: var(--vscode-font-family);
                    font-size: var(--vscode-font-size);
                    color: var(--vscode-foreground);
                    background-color: var(--vscode-editor-background);
                    padding: 20px;
                    line-height: 1.6;
                }
                .header {
                    border-bottom: 1px solid var(--vscode-panel-border);
                    padding-bottom: 15px;
                    margin-bottom: 20px;
                }
                .revision-info {
                    background-color: var(--vscode-textBlockQuote-background);
                    border-left: 4px solid var(--vscode-textBlockQuote-border);
                    padding: 15px;
                    margin-bottom: 20px;
                }
                .revision-title {
                    font-size: 1.4em;
                    font-weight: bold;
                    margin-bottom: 10px;
                    color: var(--vscode-textLink-foreground);
                }
                .revision-meta {
                    display: grid;
                    grid-template-columns: auto 1fr;
                    gap: 10px;
                    margin-bottom: 15px;
                }
                .meta-label {
                    font-weight: bold;
                    color: var(--vscode-descriptionForeground);
                }
                .original-message {
                    background-color: var(--vscode-input-background);
                    border: 1px solid var(--vscode-input-border);
                    padding: 10px;
                    border-radius: 4px;
                    white-space: pre-wrap;
                    word-break: break-word;
                }
                .ai-analysis {
                    background-color: var(--vscode-editor-background);
                    border: 1px solid var(--vscode-panel-border);
                    border-radius: 6px;
                    padding: 20px;
                }
                .ai-title {
                    font-size: 1.2em;
                    font-weight: bold;
                    margin-bottom: 15px;
                    color: var(--vscode-textLink-foreground);
                    display: flex;
                    align-items: center;
                }
                .ai-icon {
                    margin-right: 8px;
                    font-size: 1.1em;
                }
                .ai-content {
                    white-space: pre-wrap;
                    word-break: break-word;
                    line-height: 1.7;
                    background-color: var(--vscode-textCodeBlock-background);
                    padding: 15px;
                    border-radius: 4px;
                    border-left: 3px solid var(--vscode-textLink-foreground);
                }
                .file-count {
                    color: var(--vscode-descriptionForeground);
                    font-size: 0.9em;
                    margin-top: 10px;
                }
                .copy-button {
                    background-color: var(--vscode-button-background);
                    color: var(--vscode-button-foreground);
                    border: none;
                    padding: 8px 16px;
                    border-radius: 4px;
                    cursor: pointer;
                    margin-top: 15px;
                    font-size: 0.9em;
                }
                .copy-button:hover {
                    background-color: var(--vscode-button-hoverBackground);
                }
                .cache-notice {
                    background-color: var(--vscode-inputValidation-infoBackground);
                    border: 1px solid var(--vscode-inputValidation-infoBorder);
                    border-radius: 6px;
                    padding: 15px;
                    margin-bottom: 20px;
                    display: flex;
                    align-items: center;
                    justify-content: space-between;
                }
                .cache-info {
                    display: flex;
                    align-items: center;
                    gap: 10px;
                }
                .cache-icon {
                    font-size: 1.5em;
                    color: var(--vscode-notificationsInfoIcon-foreground);
                }
                .cache-text {
                    flex: 1;
                }
                .cache-title {
                    font-weight: bold;
                    color: var(--vscode-notificationsInfoIcon-foreground);
                    margin-bottom: 5px;
                }
                .cache-date {
                    font-size: 0.9em;
                    color: var(--vscode-descriptionForeground);
                }
                .refresh-button {
                    background-color: var(--vscode-button-secondaryBackground);
                    color: var(--vscode-button-secondaryForeground);
                    border: none;
                    padding: 8px 16px;
                    border-radius: 4px;
                    cursor: pointer;
                    font-size: 0.9em;
                    white-space: nowrap;
                }
                .refresh-button:hover {
                    background-color: var(--vscode-button-secondaryHoverBackground);
                }
                .real-time-notice {
                    background-color: var(--vscode-inputValidation-warningBackground);
                    border: 1px solid var(--vscode-inputValidation-warningBorder);
                    border-radius: 6px;
                    padding: 15px;
                    margin-bottom: 20px;
                    display: flex;
                    align-items: center;
                    gap: 10px;
                }
                .real-time-icon {
                    font-size: 1.5em;
                    color: var(--vscode-notificationsWarningIcon-foreground);
                }
                .real-time-text {
                    color: var(--vscode-notificationsWarningIcon-foreground);
                    font-weight: bold;
                }
            </style>
        </head>
        <body>
            <div class="header">
                <h1>🤖 AI代码分析报告</h1>
            </div>
            
            ${
              fromCache
                ? `
            <div class="cache-notice">
                <div class="cache-info">
                    <div class="cache-icon">💾</div>
                    <div class="cache-text">
                        <div class="cache-title">缓存结果 - 节省了API调用费用</div>
                        <div class="cache-date">缓存时间: ${cacheDate || '未知'}</div>
                    </div>
                </div>
                <button class="refresh-button" onclick="forceRefresh()">🔄 重新分析</button>
            </div>
            `
                : `
            <div class="real-time-notice">
                <div class="real-time-icon">🔄</div>
                <div class="real-time-text">实时AI分析结果</div>
            </div>
            `
            }
            
            <div class="revision-info">
                <div class="revision-title">修订版本 ${revision}</div>
                <div class="revision-meta">
                    <span class="meta-label">作者:</span>
                    <span>${escapeHtml(logEntry.author)}</span>
                    <span class="meta-label">日期:</span>
                    <span>${logEntry.date}</span>
                    <span class="meta-label">原始提交信息:</span>
                    <div class="original-message">${escapedMessage}</div>
                </div>
                ${logEntry.paths ? `<div class="file-count">📁 涉及 ${logEntry.paths.length} 个文件</div>` : ''}
                ${
                  filterInfo
                    ? `
                <div class="filter-info" style="margin-top: 10px; padding: 10px; background-color: var(--vscode-inputValidation-infoBackground); border-left: 3px solid var(--vscode-notificationsInfoIcon-foreground); border-radius: 4px;">
                    <div style="font-weight: bold; color: var(--vscode-notificationsInfoIcon-foreground); margin-bottom: 5px;">📊 分析范围</div>
                    <div style="font-size: 0.9em; color: var(--vscode-foreground);">
                        <div>• 总文件数: ${filterInfo.totalFiles}</div>
                        <div>• 已分析文件: ${filterInfo.analyzedFiles}</div>
                        ${filterInfo.excludedFiles.length > 0 ? `<div>• 已排除文件: ${filterInfo.excludedFiles.length} 个 (${filterInfo.excludedFiles.slice(0, 3).map(escapeHtml).join(', ')}${filterInfo.excludedFiles.length > 3 ? '...' : ''})</div>` : ''}
                        ${filterInfo.analyzedFiles < filterInfo.totalFiles ? '<div style="color: var(--vscode-descriptionForeground); font-style: italic;">* 已自动排除二进制文件和不相关文件</div>' : ''}
                    </div>
                </div>
                `
                    : ''
                }
            </div>
            
            <details><summary>实际分析清单</summary><pre>${escapeHtml((analyzedFiles || []).map((p) => p.path).join('\n'))}</pre></details>
            <div class="ai-analysis">
                <div class="ai-title">
                    <span class="ai-icon">🧠</span>
                    AI智能分析结果
                </div>
                <div class="ai-content">${escapedAnalysis}</div>
                <button class="copy-button" onclick="copyAnalysis()">📋 复制分析结果</button>
            </div>
            
            <script>
                const bridge=acquireVsCodeApi();
                function copyAnalysis(){bridge.postMessage({command:'copy'});}
                function forceRefresh(){
                    document.querySelector('.refresh-button').disabled=true;
                    bridge.postMessage({command:'retry'});
                }
                window.addEventListener('message',()=>{document.querySelector('.refresh-button').disabled=false;});
            </script>
        </body></html>`;
  }

  private _shouldExcludeFromAIAnalysis(filePath: string): boolean {
    // 检查文件扩展名
    const extension = path.extname(filePath).toLowerCase();
    if (SvnLogPanel.EXCLUDED_EXTENSIONS.includes(extension)) {
      return true;
    }

    // 检查文件路径模式
    for (const pattern of SvnLogPanel.EXCLUDED_PATTERNS) {
      if (pattern.test(filePath)) {
        return true;
      }
    }

    return false;
  }
}
