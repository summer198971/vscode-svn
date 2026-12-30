import * as vscode from 'vscode';
import * as path from 'path';
import { promises as fs } from 'fs';
import { homedir } from 'os';
import { minimatch } from 'minimatch';
import { inside, svnTarget } from './svnArgs';
import { parseSvnStatusOutput, ParsedStatusFile, parseXml, statusLabel } from './svnStatusParser';
import { SvnFilterService } from './filterService';
import type { SvnService } from './svnService';

export async function existingDirectory(target: string): Promise<string> {
  let dir = path.resolve(target);
  while (true) {
    try {
      if ((await fs.lstat(dir)).isDirectory()) return dir;
    } catch (error: any) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    }
    const parent = path.dirname(dir);
    if (dir === parent) throw new Error('找不到工作目录');
    dir = parent;
  }
}

/** 提交、更新、恢复之前先处理编辑器中尚未写入磁盘的内容。 */
export async function prepareDocuments(targets: string[], recursive: boolean): Promise<boolean> {
  const dirty = () =>
    vscode.workspace.textDocuments.filter(
      (doc) =>
        doc.isDirty &&
        doc.uri.scheme === 'file' &&
        targets.some((f) => (recursive ? inside(f, doc.uri.fsPath) : path.relative(f, doc.uri.fsPath) === ''))
    );
  const docs = dirty();
  if (!docs.length) return true;
  const choice = await vscode.window.showWarningMessage(
    '有 ' + docs.length + ' 个文件尚未保存，保存后继续？',
    { modal: true, detail: docs.map((doc) => doc.uri.fsPath).join('\n') },
    '保存后继续',
    '取消'
  );
  if (choice !== '保存后继续') return false;
  for (const doc of docs) if (!(await doc.save())) return false;
  return dirty().length === 0;
}

/** 未受控目录还无法逐项执行 status，先读取客户端的全局忽略配置用于预览。 */
async function clientIgnores() {
  let patterns =
    '*.o *.lo *.la *.al .libs *.so *.so.[0-9]* *.a *.pyc *.pyo __pycache__ *.rej *~ #*# .#* .*.swp .DS_Store [Tt]humbs.db';
  const configs =
    process.platform === 'win32'
      ? [process.env.PROGRAMDATA, process.env.APPDATA]
          .filter((dir): dir is string => !!dir)
          .map((dir) => path.join(dir, 'Subversion', 'config'))
      : ['/etc/subversion/config', path.join(homedir(), '.subversion', 'config')];
  for (const file of configs) {
    const content = await fs.readFile(file, 'utf8').catch(() => '');
    let section = '',
      continuation = false;
    for (const line of content.split(/\r?\n/)) {
      if (!line.trim() || /^\s*#/.test(line)) continue;
      if (continuation && /^\s/.test(line)) {
        patterns += ' ' + line.trim();
        continue;
      }
      continuation = false;
      if (line.startsWith('[')) section = line.trim().toLowerCase();
      const option = /^global-ignores\s*[:=]\s*(.*)$/i.exec(line);
      if (section === '[miscellany]' && option) {
        patterns = option[1];
        continuation = true;
      }
    }
  }
  return patterns;
}

export class SvnWorkspace {
  constructor(
    private readonly svn: SvnService,
    private readonly filter: SvnFilterService
  ) {}

  async root(target: string, configured?: string): Promise<string | undefined> {
    let dir = await existingDirectory(target);
    // 在配置范围内先找最近的管理目录，嵌套工作副本和外部目录仍各自独立。
    if (configured && inside(configured, dir)) {
      while (
        path.relative(configured, dir) &&
        !(await fs.stat(path.join(dir, '.svn')).catch(() => undefined))
      ) {
        dir = path.dirname(dir);
      }
    }
    // 新建子目录尚未受控，应继续向上查找最近的工作副本。
    while (true) {
      try {
        const xml = await this.svn.executeSvnCommand(['info', '--xml', '.'], dir);
        const root = parseXml(xml).getElementsByTagName('wcroot-abspath').item(0)?.textContent;
        if (root) return root;
      } catch (error) {
        if (!/E155007|E155010|W155010|E200009/.test(String(error))) throw error;
      }
      const parent = path.dirname(dir);
      if (dir === parent) return undefined;
      dir = parent;
    }
  }

  async status(target: string, ignoreExternals = true, signal?: AbortSignal): Promise<ParsedStatusFile[]> {
    const cwd = await existingDirectory(target);
    const args = [
      'status',
      '--xml',
      ...(ignoreExternals ? ['--ignore-externals'] : []),
      '--',
      svnTarget(path.resolve(target))
    ];
    // --ignore-externals 仍会列出文件型外部引用，显式提交它会修改引用源。
    const list = parseSvnStatusOutput(await this.svn.executeSvnCommand(args, cwd, true, signal), cwd).filter(
      (entry) => !ignoreExternals || !entry.fileExternal
    );
    const conflicts = list.filter((f) => f.type === 'conflict');
    if (!conflicts.length) return list;
    // 只排除元数据明确标记的冲突辅助文件，不能按文件名后缀猜测。
    const auxiliary = new Set<string>();
    for (let i = 0; i < conflicts.length; i += 50) {
      const args = ['info', '--xml', '--', ...conflicts.slice(i, i + 50).map((f) => svnTarget(f.path))];
      try {
        const xml = parseXml(await this.svn.executeSvnCommand(args, cwd, true, signal));
        for (const key of ['prev-base-file', 'prev-wc-file', 'cur-base-file', 'prop-file']) {
          for (const node of Array.from(xml.getElementsByTagName(key))) {
            if (node.textContent) auxiliary.add(path.resolve(cwd, node.textContent));
          }
        }
      } catch (error) {
        if (signal?.aborted) throw error; /* 树冲突的节点可能已删除，仍须展示冲突。 */
      }
    }
    return list.filter((f) => !auxiliary.has(f.path));
  }

  async fileStatus(target: string): Promise<string> {
    const cwd = await existingDirectory(path.dirname(target));
    const xml = await this.svn.executeSvnCommand(
      [
        'status',
        '--xml',
        '--no-ignore',
        '--verbose',
        '--depth',
        'empty',
        '--',
        svnTarget(path.resolve(target))
      ],
      cwd
    );
    const node = parseXml(xml).getElementsByTagName('wc-status').item(0);
    if (node?.getAttribute('file-external') === 'true') return '外部引用';
    const item = parseSvnStatusOutput(xml, cwd).find((f) => f.path === path.resolve(target));
    if (item) return statusLabel(item);
    const state = node?.getAttribute('item');
    if (state === 'ignored') return '已忽略';
    if (state === 'normal') return '无修改';
    return (await fs.lstat(target).catch(() => undefined)) ? '未版本控制' : '无修改';
  }

  /** 新目录只读展开，避免在选择前改变工作副本。最终添加时还会用 SVN 核对忽略规则。 */
  async candidates(folder: string): Promise<ParsedStatusFile[]> {
    const root = await this.svn.workingCopyRoot(folder);
    if (!root || !inside(root, folder)) return [];
    let scope = path.resolve(folder);
    while (path.relative(root, scope)) {
      const status = await this.fileStatus(scope);
      if (status === '已删除' && path.relative(scope, folder)) return [];
      if (status !== '未版本控制') break;
      scope = path.dirname(scope);
    }
    const entries = (await this.status(scope)).filter(
      (e) => inside(folder, e.path) || inside(e.path, folder)
    );
    const deleted = new Set(entries.filter((entry) => entry.type === 'deleted').map((entry) => entry.path));
    const result: ParsedStatusFile[] = [];
    let defaults: string | undefined;
    const ignores = new Map<string, string[]>();
    const visit = async (dir: string, patterns: string[]) => {
      const children = await fs.readdir(dir, { withFileTypes: true });
      if (children.some((c) => c.name === '.svn')) return;
      for (const child of children) {
        const file = path.join(dir, child.name);
        if (!inside(folder, file) && !inside(file, folder)) continue;
        if (child.isDirectory() && (await fs.stat(path.join(file, '.svn')).catch(() => undefined))) continue;
        if (
          this.filter.shouldExcludeFile(file, root) ||
          patterns.some((p) => minimatch(child.name, p, { dot: true, nocomment: true, nonegate: true }))
        )
          continue;
        result.push({
          path: file,
          displayName: path.relative(folder, file),
          directory: child.isDirectory(),
          type: 'unversioned',
          status: '?',
          item: 'unversioned',
          props: 'none',
          treeConflicted: false
        });
        if (child.isDirectory()) await visit(file, patterns);
      }
    };
    for (const entry of entries) {
      if (entry.type === 'unversioned') {
        // 保留本地的已删除目录中可能仍有草稿，SVN 不允许在其下重新登记子项。
        if (deleted.size) {
          let dir = path.dirname(entry.path);
          while (!deleted.has(dir) && inside(root, dir) && path.relative(root, dir)) dir = path.dirname(dir);
          if (deleted.has(dir)) continue;
        }
        entry.directory = (await fs.lstat(entry.path).catch(() => undefined))?.isDirectory();
        if (entry.directory && !this.filter.shouldExcludeFile(entry.path, root)) {
          if (await fs.stat(path.join(entry.path, '.svn')).catch(() => undefined)) continue;
          const parent = path.dirname(entry.path);
          if (!ignores.has(parent)) {
            const xml = parseXml(
              await this.svn.executeSvnCommand(
                ['propget', 'svn:global-ignores', '--xml', '--show-inherited-props', '.'],
                parent
              )
            );
            const props = ['property', 'inherited_property'].flatMap((k) =>
              Array.from(xml.getElementsByTagName(k)).map((n) => n.textContent || '')
            );
            defaults ??= await clientIgnores();
            ignores.set(parent, [defaults, ...props].join(' ').split(/\s+/).filter(Boolean));
          }
          await visit(entry.path, ignores.get(parent)!);
        }
      }
      result.push(entry);
    }
    return result
      .filter((e) => inside(folder, e.path))
      .map((e) => ({ ...e, displayName: path.relative(folder, e.path) || '.' }))
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }
}
