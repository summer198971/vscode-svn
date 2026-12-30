import { settings } from './extensionIdentity';
import * as vscode from 'vscode';
import * as path from 'path';
import { promises as fs } from 'fs';
import { SvnFilterService } from './filterService';
import { SvnAuthService } from './svnAuthService';
import { inside, svnTarget, withSvnFile, withTargets } from './svnArgs';
import { SvnRunner } from './svnRunner';
import { existingDirectory, prepareDocuments, SvnWorkspace } from './svnWorkspace';
import { parseXml, ParsedStatusFile } from './svnStatusParser';
import { SvnOperations } from './svnOperations';
import { changeSharedIgnore, IgnoreAction, ignoreChanges } from './svnIgnore';

export interface ConflictFile {
  path: string;
  displayName: string;
  conflictType: 'text' | 'tree' | 'property';
  status: string;
}
export type CommitResult =
  | { status: 'committed'; revision: string }
  | { status: 'skipped' | 'cancelled' | 'unchanged' | 'updated' | 'conflict'; revision?: undefined };
export type UpdateResult = { status: 'updated' | 'skipped' | 'cancelled' | 'conflict'; output: string };

export function validateMessage(message: string): string | undefined {
  if (!message.trim() && !settings().get('allowEmptyCommitMessage', false)) return '请输入提交信息';
}

/** 所有写操作按工作副本排队，同一任务内部使用不重复入队的私有方法。 */
export class SvnService {
  readonly filterService: SvnFilterService;
  private readonly runner: SvnRunner;
  private readonly workspace: SvnWorkspace;
  private readonly pending = new Map<string, Promise<unknown>>();
  readonly operations: SvnOperations;

  constructor(context?: vscode.ExtensionContext) {
    this.filterService = new SvnFilterService(context?.globalState, this);
    this.workspace = new SvnWorkspace(this, this.filterService);
    const output = vscode.window.createOutputChannel('SVN');
    context?.subscriptions?.push(output);
    this.runner = new SvnRunner(output, context ? new SvnAuthService(context) : undefined);
    this.operations = new SvnOperations(this, this.runner);
  }

  executeSvnBytes(args: string[], cwd: string, signal?: AbortSignal) {
    return this.runner.execute(args, cwd, signal);
  }
  async executeSvnCommand(args: string[], cwd: string, _useXml = false, signal?: AbortSignal) {
    return (await this.executeSvnBytes(args, cwd, signal)).toString('utf8');
  }
  getFileContent(target: string, cwd: string) {
    return this.executeSvnBytes(['cat', '--', target], cwd);
  }
  async isSvnInstalled() {
    try {
      await this.executeSvnCommand(['--version', '--quiet'], process.cwd());
      return true;
    } catch {
      return false;
    }
  }
  async setCustomSvnRoot(dir: string) {
    const root = await this.workspace.root(dir);
    if (!root || path.relative(root, dir)) return false;
    await settings().update('customSvnRoot', root, vscode.ConfigurationTarget.Workspace);
    return true;
  }
  getCustomSvnRoot() {
    return settings().get<string>('customSvnRoot');
  }
  async clearCustomSvnRoot() {
    await settings().update('customSvnRoot', undefined, vscode.ConfigurationTarget.Workspace);
  }
  async workingCopyRoot(target: string) {
    return this.workspace.root(target, this.getCustomSvnRoot());
  }
  async isInWorkingCopy(target: string) {
    return !!(await this.workingCopyRoot(target));
  }
  status(folder: string, ignoreExternals = true, signal?: AbortSignal) {
    return this.workspace.status(folder, ignoreExternals, signal);
  }
  candidates(folder: string) {
    return this.workspace.candidates(folder);
  }
  async filterCandidates(entries: ParsedStatusFile[], root: string): Promise<ParsedStatusFile[]> {
    const excluded = entries.filter(
      (e) => e.type !== 'conflict' && this.filterService.shouldExcludeFile(e.path, root)
    );
    if (!excluded.length) return entries;
    const hidden = new Set(excluded.map((e) => e.path));
    for (const file of await ignoreChanges(this, excluded, root)) hidden.delete(file);
    const blocked = new Set(
      excluded
        .filter((e) => hidden.has(e.path) && ['added', 'unversioned', 'replaced'].includes(e.type))
        .map((e) => e.path)
    );
    return entries.filter((entry) => {
      if (hidden.has(entry.path)) return false;
      if (!blocked.size || entry.type === 'conflict') return true;
      for (let dir = path.dirname(entry.path); inside(root, dir); dir = path.dirname(dir)) {
        if (blocked.has(dir)) return false;
        if (dir === root) break;
      }
      return true;
    });
  }
  changeSharedIgnore(file: string, action: IgnoreAction): Promise<string> {
    const target = path.resolve(file);
    return this.write(target, (root) => changeSharedIgnore(this, root, target, action));
  }
  getFileStatus(target: string) {
    return this.workspace.fileStatus(target);
  }

  async write<T>(target: string, run: (root: string) => Promise<T>): Promise<T> {
    const root = await this.workingCopyRoot(target);
    if (!root) throw new Error('目标不在工作副本中');
    const previous = this.pending.get(root) || Promise.resolve();
    const current = previous.catch(() => undefined).then(() => run(root));
    this.pending.set(root, current);
    try {
      return await current;
    } finally {
      if (this.pending.get(root) === current) this.pending.delete(root);
    }
  }

  async commit(file: string, message: string): Promise<CommitResult> {
    return this.commitFiles([file], message, path.dirname(file), undefined, true);
  }

  async commitFiles(
    files: string[],
    message: string,
    basePath: string,
    expected?: ParsedStatusFile[],
    single = false
  ): Promise<CommitResult> {
    const invalid = validateMessage(message);
    if (invalid) throw new Error(invalid);
    if (!files.length) return { status: 'skipped' };
    return this.write(basePath, async (root) => {
      const selected = Array.from(new Set(files.map((f) => path.resolve(basePath, f))));
      if (selected.some((f) => !inside(basePath, f) || !inside(root, f)))
        throw new Error('选中目标不属于当前目录');
      if (selected.some((f) => this.filterService.isLocallyIgnored(f, root))) return { status: 'skipped' };
      if (!(await prepareDocuments(selected, false))) return { status: 'cancelled' };
      let scope = path.resolve(basePath);
      while (path.relative(root, scope)) {
        const status = await this.getFileStatus(scope);
        if (status === '已忽略' || (status === '已删除' && !selected.includes(scope)))
          return { status: 'skipped' };
        if (status !== '未版本控制' && status !== '已添加') break;
        scope = path.dirname(scope);
      }
      const selection = new Set(selected);
      const previous = new Map(expected?.map((e) => [e.path, e]));
      for (let attempt = 0; attempt < 2; attempt++) {
        // 普通单文件只检查目标节点，避免为一次提交递归扫描整个项目。
        const direct =
          single && selected.length === 1 && scope === basePath && path.dirname(selected[0]) === scope;
        if (direct && (await fs.stat(path.join(selected[0], '.svn')).catch(() => undefined)))
          throw new Error('不能跨工作副本提交');
        const entries = direct ? await this.status(selected[0]) : await this.candidates(scope);
        const index = new Map(entries.map((f) => [f.path, f]));
        const excluded = new Set(selected.filter((file) => this.filterService.shouldExcludeFile(file, root)));
        const exceptions = await ignoreChanges(
          this,
          entries.filter(
            (e) =>
              selection.has(e.path) &&
              (e.type === 'deleted' || (e.props === 'modified' && excluded.has(e.path)))
          ),
          root
        );
        for (const file of excluded) if (!exceptions.has(file)) return { status: 'skipped' };
        const targets = new Map<string, ParsedStatusFile>();
        for (const file of selected) {
          const entry = index.get(file);
          if (!entry) {
            if (selected.length === 1 && !expected)
              return { status: (await this.getFileStatus(file)) === '无修改' ? 'unchanged' : 'skipped' };
            throw new Error('目标不在变更清单内，请刷新后重选 ' + file);
          }
          if (direct && entry.type === 'unversioned' && (await this.getFileStatus(file)) === '已忽略')
            return { status: 'skipped' };
          // 未保存文档的预览无法区分无属性和有但未修改的属性。
          const before = previous.get(file);
          if (
            !attempt &&
            expected &&
            (before?.type !== entry.type ||
              before.item !== entry.item ||
              (before.props === 'modified') !== (entry.props === 'modified') ||
              (before.props === 'conflicted') !== (entry.props === 'conflicted'))
          )
            throw new Error('文件状态已变化，请重新确认 ' + file);
          if (entry.type === 'conflict') return { status: 'conflict' };
          if (single && !expected && entry.type === 'deleted')
            throw new Error('该文件已登记为删除，请打开父目录的提交面板核对删除和属性变更');
          if (['obstructed', 'unknown'].includes(entry.type)) throw new Error('请先处理异常状态 ' + file);
          if ([entry.movedFrom, entry.movedTo].some((other) => other && !selection.has(other)))
            throw new Error('移动操作需要同时选择来源和目标');
          targets.set(file, entry);
          for (let dir = path.dirname(file); inside(root, dir); dir = path.dirname(dir)) {
            const parent = index.get(dir);
            if (parent && ['added', 'unversioned', 'replaced'].includes(parent.type)) {
              if (!selection.has(dir) && this.filterService.shouldExcludeFile(dir, root))
                throw new Error('新增父目录已被排除，无法随子项提交 ' + dir);
              if (!selection.has(dir) && parent.props === 'modified')
                throw new Error('新增父目录有属性变更，请在上级目录核对并同时勾选 ' + dir);
              if ((parent.copied || parent.type === 'replaced') && !selection.has(dir))
                throw new Error('请同时选择复制或替换的父目录 ' + dir);
              targets.set(dir, parent);
            }
            if (dir === root) break;
          }
        }
        const plan = Array.from(targets.values()).sort((a, b) => a.path.length - b.path.length);
        const missing = plan.filter((e) => e.type === 'missing');
        const structural = plan.filter(
          (e) => e.copied || ['deleted', 'missing', 'replaced'].includes(e.type)
        );
        for (const parent of structural) {
          if (
            entries.some(
              (e) => inside(parent.path, e.path) && !targets.has(e.path) && e.type !== 'unversioned'
            )
          )
            throw new Error('目录操作涉及未选中的变更，请检查 ' + parent.path);
        }
        // 复制和删除在仓库中是整棵子树操作，浅层提交也会影响后代。
        const affected = new Set<string>();
        if (structural.length) {
          const xml = await withTargets(
            structural.map((e) => e.path),
            (args) => this.executeSvnCommand(['info', '--xml', '-R', ...args], scope)
          );
          for (const node of Array.from(parseXml(xml).getElementsByTagName('entry'))) {
            const name = node.getAttribute('path');
            if (!name) continue;
            const file = path.resolve(scope, name);
            if (
              this.filterService.shouldExcludeFile(file, root) &&
              (this.filterService.isLocallyIgnored(file, root) ||
                !structural.some((e) => exceptions.has(e.path) && inside(e.path, file)))
            )
              throw new Error('目录变更涉及排除项，已停止提交 ' + file);
            if (!targets.has(file)) affected.add(file);
          }
        }
        if (
          affected.size ||
          missing.length ||
          structural.some((e) => (e.copied && !e.movedFrom) || e.type === 'replaced')
        ) {
          const detail = [
            ...plan.map((e) => e.status + ' ' + path.relative(root, e.path)),
            ...Array.from(affected, (f) => '随目录变更 ' + path.relative(root, f))
          ];
          const answer = await vscode.window.showWarningMessage(
            '请确认提交范围。丢失项将登记为删除，目录复制、移动或删除会影响整棵子树。',
            { modal: true, detail: detail.join('\n') },
            '确认提交'
          );
          if (answer !== '确认提交') return { status: 'cancelled' };
        }
        if (!(await prepareDocuments(selected, false))) return { status: 'cancelled' };
        const additions = plan.filter((e) => e.type === 'unversioned');
        // 先登记父目录，再以 SVN 返回的实际忽略规则核验下一层。每层只执行一次添加。
        const levels = new Map<number, string[]>();
        for (const entry of additions) {
          const depth = entry.path.split(path.sep).length;
          if (!levels.has(depth)) levels.set(depth, []);
          levels.get(depth)!.push(entry.path);
        }
        for (const level of Array.from(levels.keys()).sort((a, b) => a - b)) {
          const paths = levels.get(level)!;
          if (levels.size > 1) {
            const allowed = new Set(
              (await this.status(scope)).filter((e) => e.type === 'unversioned').map((e) => e.path)
            );
            if (paths.some((p) => !allowed.has(p)))
              throw new Error('新增条目被 SVN 忽略或状态已变化，请刷新清单');
          }
          await withTargets(paths, (args) =>
            this.executeSvnCommand(['add', '--depth', 'empty', ...args], scope)
          );
        }
        if (missing.length) {
          for (const e of missing) {
            try {
              await fs.lstat(e.path);
              throw new Error('丢失文件已恢复，请刷新 ' + e.path);
            } catch (error: any) {
              if (error.code !== 'ENOENT') throw error;
            }
          }
          const top = missing.filter((e) => !missing.some((p) => p !== e && inside(p.path, e.path)));
          await withTargets(
            top.map((e) => e.path),
            (args) => this.executeSvnCommand(['delete', '--keep-local', ...args], scope)
          );
        }
        try {
          const output = await withSvnFile(message.trim() ? message : '', (file) =>
            withTargets(
              plan.map((e) => e.path),
              (args) =>
                this.executeSvnCommand(
                  ['commit', '--depth', 'empty', '--file', file, '--encoding', 'UTF-8', ...args],
                  scope
                )
            )
          );
          const revision = /(?:Committed revision|提交后的版本为|已提交版本|提交的版本为)\s*(\d+)/i.exec(
            output
          )?.[1];
          if (revision) return { status: 'committed', revision };
          if (!output.trim()) return { status: 'unchanged' };
          throw new Error('未识别到已提交的版本号，请先核对仓库日志，避免重复提交');
        } catch (error) {
          if (attempt || !/E155011|E160028|E170004|out of date|已过时/i.test(String(error))) throw error;
          const answer = await vscode.window.showWarningMessage(
            '工作副本已过期，本次没有提交。',
            {
              modal: true,
              detail:
                scope +
                (additions.length || missing.length
                  ? '\n已登记的新增或删除将保留在本地，可在变更清单中核对。'
                  : '')
            },
            '更新后确认重试',
            '仅更新不重试',
            '取消'
          );
          if (answer !== '更新后确认重试' && answer !== '仅更新不重试') return { status: 'cancelled' };
          const result = await this.updateNow(direct ? selected[0] : scope);
          if (result.status !== 'updated' || answer === '仅更新不重试') return { status: result.status };
          if (
            (await vscode.window.showWarningMessage(
              '更新完成，确认重新提交这些目标？',
              { modal: true, detail: selected.join('\n') },
              '重新提交'
            )) !== '重新提交'
          )
            return { status: 'updated' };
        }
      }
      throw new Error('请刷新后重试');
    });
  }

  update(target: string): Promise<UpdateResult> {
    return this.write(target, async (root) => {
      if (this.filterService.shouldExcludeFile(target, root))
        return { status: 'skipped', output: '目标在排除列表内' };
      return this.updateNow(target);
    });
  }
  private async updateNow(target: string): Promise<UpdateResult> {
    if (!(await prepareDocuments([target], true))) return { status: 'cancelled', output: '已取消更新' };
    const cwd = await existingDirectory(target);
    const output = await this.executeSvnCommand(
      ['update', '--accept', 'postpone', '--', svnTarget(target)],
      cwd
    );
    if ((await this.status(target, false)).some((f) => f.type === 'conflict'))
      return { status: 'conflict', output };
    return { status: /^(Skipped|跳过|已跳过)/im.test(output) ? 'skipped' : 'updated', output };
  }
  private async change(files: string[], command: string[], recursive = false) {
    if (!files.length) return;
    await this.write(files[0], async (root) => {
      if (files.some((file) => !inside(root, file))) throw new Error('操作目标跨越工作副本');
      if (
        recursive &&
        command[0] === 'revert' &&
        files.some((file) => this.filterService.shouldExcludeFolder(file, root))
      )
        throw new Error('该目录已被排除，未执行恢复');
      if (!(await prepareDocuments(files, recursive))) throw new Error('已取消操作');
      await withTargets(files, (args) => this.executeSvnCommand([...command, ...args], root));
    });
  }
  revertFile(file: string) {
    return this.revertFiles([file]);
  }
  revertFiles(files: string[]) {
    return this.change(files, ['revert', '--depth', 'empty']);
  }
  revertFolder(folder: string) {
    return this.change([folder], ['revert', '--depth', 'infinity'], true);
  }
  removeFiles(files: string[]) {
    return this.change(files, ['delete', '--force'], true);
  }
  setChangelist(files: string[], name: string) {
    return this.change(files, ['changelist', name]);
  }
  removeFromChangelist(files: string[]) {
    return this.change(files, ['changelist', '--remove']);
  }
  async lockFile(file: string, message?: string, force = false) {
    await this.write(file, async () => {
      const run = (extra: string[]) =>
        this.executeSvnCommand(
          ['lock', ...(force ? ['--force'] : []), ...extra, '--', svnTarget(file)],
          path.dirname(file)
        );
      if (message) await withSvnFile(message, (f) => run(['--file', f, '--encoding', 'UTF-8']));
      else await run([]);
    });
  }
  async unlockFile(file: string, force = false) {
    await this.write(file, () =>
      this.executeSvnCommand(
        ['unlock', ...(force ? ['--force'] : []), '--', svnTarget(file)],
        path.dirname(file)
      )
    );
  }
  async getLockInfo(file: string) {
    const info = async (head: boolean) =>
      parseXml(
        await this.executeSvnCommand(
          ['info', '--xml', ...(head ? ['-r', 'HEAD'] : []), '--', svnTarget(file)],
          path.dirname(file)
        )
      )
        .getElementsByTagName('lock')
        .item(0);
    const local = await info(false);
    const lock = await info(true).catch(() => local);
    const get = (key: string) => lock?.getElementsByTagName(key).item(0)?.textContent || undefined;
    const token = get('token');
    return {
      locked: !!lock,
      owner: get('owner'),
      token,
      comment: get('comment'),
      created: get('created'),
      isCurrentUser: !!token && token === local?.getElementsByTagName('token').item(0)?.textContent
    };
  }
}
