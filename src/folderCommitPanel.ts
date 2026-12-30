import * as vscode from 'vscode';
import * as path from 'path';
import { promises as fs } from 'fs';
import { randomBytes } from 'crypto';
import { AiService } from './aiService';
import { CommitLogStorage } from './commitLogStorage';
import { mapLimited, SvnDiffProvider } from './diffProvider';
import { namespace, settings } from './extensionIdentity';
import { inside } from './svnArgs';
import { ignoreChanges } from './svnIgnore';
import { SvnLogPanel } from './svnLogPanel';
import { SvnService } from './svnService';
import { ParsedStatusFile, statusLabel } from './svnStatusParser';
import { prepareDocuments } from './svnWorkspace';
import { TemplateManager } from './templateManager';

type FileStatus = ParsedStatusFile & {
  label: string;
  propertyOnly: boolean;
  dirty: boolean;
  commitName: string;
};
interface PanelMessage {
  command: string;
  file?: string;
  files?: string[];
  message?: string;
  draft?: string;
  prefix?: string;
  request?: number;
  version?: number;
}
const blocked = (file: ParsedStatusFile) => ['conflict', 'obstructed', 'unknown'].includes(file.type);

/** 单文件和目录共享清单、预览和提交校验，每个目标独立保留草稿。 */
export class SvnFolderCommitPanel {
  private static readonly panels = new Map<string, SvnFolderCommitPanel>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly undoIgnore = new Map<string, string>();
  private files: FileStatus[] = [];
  private busy = false;
  private disposed = false;
  private refreshPending = false;
  private version = 0;
  private refreshing = Promise.resolve();
  private ai?: AiService;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly folderPath: string,
    private readonly svnService: SvnService,
    private readonly diffProvider: SvnDiffProvider,
    private readonly logStorage: CommitLogStorage,
    private readonly singleFile?: string
  ) {
    panel.onDidDispose(
      () => {
        this.disposed = true;
        SvnFolderCommitPanel.panels.delete(this.target);
        this.disposables.forEach((disposable) => disposable.dispose());
      },
      undefined,
      this.disposables
    );
    panel.webview.onDidReceiveMessage(
      (message) =>
        this.receive(message).catch((error) => {
          vscode.window.showErrorMessage('SVN 操作失败，' + error.message);
        }),
      undefined,
      this.disposables
    );
  }

  private get target() {
    return this.singleFile ?? this.folderPath;
  }

  public static async createOrShow(
    extensionUri: vscode.Uri,
    folderPath: string,
    svnService: SvnService,
    diffProvider: SvnDiffProvider,
    logStorage: CommitLogStorage,
    singleFile?: string
  ) {
    const target = singleFile ?? folderPath;
    const existing = this.panels.get(target);
    if (existing) {
      existing.panel.reveal();
      return existing.refresh();
    }
    const panel = vscode.window.createWebviewPanel(
      'svnFolderCommit',
      'SVN 提交 · ' + path.basename(target),
      vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.One,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] }
    );
    const instance = new SvnFolderCommitPanel(
      panel,
      folderPath,
      svnService,
      diffProvider,
      logStorage,
      singleFile
    );
    this.panels.set(target, instance);
    try {
      const nonce = randomBytes(16).toString('hex');
      const html = await new TemplateManager(extensionUri).loadInlineTemplate('folderCommitPanel', {
        NONCE: nonce
      });
      if (!instance.disposed) panel.webview.html = html.replace('<script>', '<script nonce="' + nonce + '">');
    } catch (error) {
      panel.dispose();
      throw error;
    }
  }

  public static async refreshFor(file: string) {
    await Promise.all(
      Array.from(this.panels.values(), (instance) => {
        if (inside(instance.target, file) || inside(file, instance.target)) return instance.refresh();
      })
    );
  }

  private post(command: string, data: object = {}) {
    if (!this.disposed) void this.panel.webview.postMessage({ command, ...data });
  }

  private refresh() {
    this.refreshing = this.refreshing.then(async () => {
      if (this.disposed) return;
      if (this.busy) {
        this.refreshPending = true;
        return;
      }
      this.refreshPending = false;
      this.post('loading');
      try {
        const { files, excluded, requiredParents } = await this.readChanges();
        this.files = files;
        this.post('changes', {
          files,
          excluded,
          requiredParents,
          target: this.target,
          single: !!this.singleFile,
          version: ++this.version,
          allowEmpty: settings().get('allowEmptyCommitMessage', false),
          prefixes: this.logStorage.getPrefixes(),
          history: this.logStorage.getLogs().map((log) => log.message),
          undo: Object.fromEntries(this.undoIgnore)
        });
      } catch (error) {
        this.files = [];
        this.post('failed', { error: String(error) });
      }
    });
    return this.refreshing;
  }

  private async readChanges() {
    const root = await this.svnService.workingCopyRoot(this.target);
    if (!root) throw new Error('目标不在工作副本中');
    if (!inside(root, this.folderPath)) throw new Error('目标不属于当前工作副本');
    // 受控目录下的单文件直接查询节点，在未受控目录中则沿用清单的忽略规则。
    let scope = path.resolve(this.folderPath);
    const parents: string[] = [];
    while (
      path.relative(root, scope) &&
      ['未版本控制', '已添加'].includes(await this.svnService.getFileStatus(scope))
    ) {
      parents.unshift(scope);
      scope = path.dirname(scope);
    }
    const entries =
      this.singleFile && !parents.length
        ? await this.svnService.status(this.singleFile)
        : await this.svnService.candidates(this.target);
    const dirty = new Set(
      vscode.workspace.textDocuments
        .filter((doc) => doc.isDirty && doc.uri.scheme === 'file')
        .map((doc) => doc.uri.fsPath)
    );
    // 仅编辑器有改动时，保存后必须仍是当前受控文件的修改，不能转为新增或删除。
    if (
      this.singleFile &&
      !entries.length &&
      dirty.has(this.singleFile) &&
      (await this.svnService.getFileStatus(this.singleFile)) === '无修改'
    ) {
      entries.push({
        path: this.singleFile,
        displayName: path.basename(this.singleFile),
        type: 'modified',
        status: 'M',
        item: 'modified',
        props: 'none',
        treeConflicted: false
      });
    }
    const excludedParent = parents.some(
      (dir) => dir !== this.target && this.svnService.filterService.shouldExcludeFile(dir, root)
    );
    const visible = excludedParent ? [] : await this.svnService.filterCandidates(entries, root);
    const showMissing = settings().get('showMissingFiles', true);
    const selected = visible.filter(
      (file) =>
        (!this.singleFile || file.path === this.singleFile) && (showMissing || file.type !== 'missing')
    );
    const retained = await ignoreChanges(
      this.svnService,
      selected.filter((file) => file.type === 'deleted'),
      root
    );
    // 打开新目录内部或单文件时，实际提交还需登记面板范围之外的新增父目录。
    const requiredParents = parents
      .filter((file) => !selected.some((entry) => entry.path === file))
      .map((file) => ({ path: file, commitName: path.relative(scope, file) }));
    const files = await mapLimited(selected, async (file): Promise<FileStatus> => {
      const propertyOnly = file.item === 'normal' && file.props === 'modified';
      const directory =
        file.directory ??
        (propertyOnly || ['added', 'replaced'].includes(file.type)
          ? await fs.lstat(file.path).then(
              (stat) => stat.isDirectory(),
              () => false
            )
          : false);
      const unsaved = dirty.has(file.path);
      const label = retained.has(file.path) ? '停止托管' : statusLabel(file);
      return {
        ...file,
        directory,
        propertyOnly,
        dirty: unsaved,
        label: label + (unsaved ? ' · 未保存' : ''),
        displayName: this.singleFile ? path.basename(file.path) : file.displayName,
        commitName: path.relative(scope, file.path) || '.'
      };
    });
    return { files, excluded: entries.length - files.length, requiredParents };
  }

  private async commit(entries: FileStatus[], message: string) {
    const result = await this.svnService.commitFiles(
      entries.map((file) => file.path),
      message,
      this.folderPath,
      entries,
      !!this.singleFile
    );
    if (result.status === 'committed') {
      this.logStorage.addLog(message, this.target);
      this.post('committed');
      vscode.window.showInformationMessage('已提交到 r' + result.revision);
      this.panel.dispose();
      SvnLogPanel.invalidate();
      return;
    }
    const labels = {
      conflict: '请先解决冲突',
      skipped: '已跳过提交',
      updated: '仅更新，未提交',
      cancelled: '已取消提交',
      unchanged: '没有变更'
    };
    vscode.window.showInformationMessage(labels[result.status]);
  }

  private async generate(entries: FileStatus[], { draft, prefix }: PanelMessage) {
    if (
      !(await prepareDocuments(
        entries.map((file) => file.path),
        false
      ))
    )
      return;
    // 保存后可能与基线一致，也可能在面板打开期间被忽略，重新核对后再交给模型。
    const current = new Map((await this.readChanges()).files.map((file) => [file.path, file]));
    const selected = entries.map((file) => {
      const now = current.get(file.path);
      if (!now || blocked(now) || now.type !== file.type) {
        this.refreshPending = true;
        throw new Error('所选变更已失效，请重新确认后再生成日志');
      }
      return now;
    });
    const diffs = await this.diffProvider.collectDiffs(selected, this.folderPath);
    this.ai ??= new AiService();
    const message = await this.ai.generateCommitMessage(diffs.join('\n\n'));
    if (!this.refreshPending && message.trim()) this.post('generated', { message, draft, prefix });
  }

  private async changeFiles(command: string, entries: FileStatus[]) {
    if (command === 'setChangelist' || command === 'removeChangelist') {
      const eligible = entries
        .filter(
          (file) =>
            !file.directory && file.type !== 'unversioned' && (command === 'setChangelist' || file.changelist)
        )
        .map((file) => file.path);
      if (!eligible.length) throw new Error('请选择已托管的文件');
      if (command === 'setChangelist') {
        const name = (await vscode.window.showInputBox({ prompt: '变更列表名称' }))?.trim();
        if (name) await this.svnService.setChangelist(eligible, name);
      } else {
        await this.svnService.removeFromChangelist(eligible);
      }
      return;
    }
    const revert = command === 'revertFiles';
    const eligible = entries.filter((file) =>
      revert
        ? ['modified', 'deleted', 'missing'].includes(file.type)
        : !file.directory && !['deleted', 'missing'].includes(file.type)
    );
    if (!eligible.length) return;
    const action = revert ? '确定恢复' : '确定删除';
    const detail = revert
      ? '丢弃本地修改，此操作不可撤销。'
      : '已托管的文件将从本地删除并安排从仓库删除，未托管的文件移入回收站。';
    const choice = await vscode.window.showWarningMessage(
      action + ' ' + eligible.length + ' 项吗？',
      { modal: true, detail: eligible.map((file) => file.displayName).join('\n') + '\n' + detail },
      action
    );
    if (choice !== action) return;
    const paths = eligible.map((file) => file.path);
    if (!(await prepareDocuments(paths, false))) return;
    // 确认对话框期间可能发生替换，禁止将文件操作扩展到意外出现的目录。
    const current = new Map((await this.readChanges()).files.map((file) => [file.path, file]));
    for (const file of eligible) {
      const now = current.get(file.path);
      if (
        !now ||
        now.type !== file.type ||
        now.item !== file.item ||
        (!revert && (await fs.lstat(file.path)).isDirectory())
      ) {
        throw new Error('文件状态已变化，请重新选择 ' + file.displayName);
      }
    }
    if (revert) return this.svnService.revertFiles(paths);
    const tracked = eligible.filter((file) => file.type !== 'unversioned');
    if (tracked.length) await this.svnService.removeFiles(tracked.map((file) => file.path));
    for (const file of eligible.filter((file) => file.type === 'unversioned')) {
      await vscode.workspace.fs.delete(vscode.Uri.file(file.path), { useTrash: true });
    }
  }

  private async ignore(command: string, entry?: FileStatus) {
    const undo = command.startsWith('unignore');
    const key = undo ? command : 'un' + command;
    const file = undo ? this.undoIgnore.get(key) : entry?.path;
    if (
      !file ||
      (!undo &&
        (!entry ||
          blocked(entry) ||
          entry.type === 'deleted' ||
          entry.displayName === '.' ||
          (command === 'ignoreShared' && entry.type !== 'unversioned')))
    )
      return;
    if (await vscode.commands.executeCommand<boolean>(namespace + '.' + command, vscode.Uri.file(file))) {
      if (undo) this.undoIgnore.delete(key);
      else this.undoIgnore.set(key, file);
      this.post('undoIgnore', { undo: Object.fromEntries(this.undoIgnore) });
    }
  }

  private async receive(message: PanelMessage) {
    const { command, request } = message;
    const entry = this.files.find((file) => file.path === message.file);
    switch (command) {
      case 'ready':
      case 'refresh':
        return this.refresh();
      case 'log':
        if (this.singleFile && this.files.some((file) => ['added', 'unversioned'].includes(file.type))) {
          vscode.window.showInformationMessage('该文件还没有提交记录，正在打开父目录日志');
          return vscode.commands.executeCommand(namespace + '.viewLog', vscode.Uri.file(this.folderPath));
        }
        return vscode.commands.executeCommand(namespace + '.viewLog', vscode.Uri.file(this.target));
      case 'fileLog':
        if (entry) return vscode.commands.executeCommand(namespace + '.viewLog', vscode.Uri.file(entry.path));
        return;
      case 'choose':
        return vscode.commands.executeCommand(namespace + '.openChanges');
      case 'cancel':
        if (!this.busy) this.panel.dispose();
        return;
      case 'savePrefix':
        return this.logStorage.addPrefix(message.message?.trim() ?? '');
      case 'ignoreLocal':
      case 'ignoreShared':
      case 'unignoreLocal':
      case 'unignoreShared':
        if (!this.busy) await this.ignore(command, entry);
        return;
      case 'open':
        if (entry) await this.diffProvider.showDiff(entry);
        return;
      case 'preview':
        if (!entry) return;
        try {
          this.post('preview', { request, ...(await this.diffProvider.preview(this.folderPath, entry)) });
        } catch (error) {
          this.post('preview', { request, notice: String(error) });
        }
        return;
    }
    if (this.busy || this.disposed) return;
    this.busy = true;
    this.post('busy', { active: true });
    let refresh = command !== 'generate';
    try {
      await this.refreshing;
      const paths = new Set(message.files);
      const selected = this.files.filter((file) => paths.has(file.path));
      if (
        !selected.length ||
        selected.length !== paths.size ||
        selected.some(blocked) ||
        (message.version !== undefined && message.version !== this.version)
      ) {
        throw new Error('变更清单已过期，请刷新并重新勾选文件');
      }
      switch (command) {
        case 'commit':
          await this.commit(selected, message.message ?? '');
          break;
        case 'generate':
          refresh = selected.some((file) => file.dirty);
          await this.generate(selected, message);
          break;
        case 'revertFiles':
        case 'deleteFiles':
        case 'setChangelist':
        case 'removeChangelist':
          await this.changeFiles(command, selected);
          break;
      }
    } finally {
      this.busy = false;
      this.post('busy', { active: false });
      if (refresh) await SvnFolderCommitPanel.refreshFor(this.target);
      else if (this.refreshPending) await this.refresh();
    }
  }
}
