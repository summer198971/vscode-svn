import * as path from 'path';
import { promises as fs } from 'fs';
import { inside, svnTarget, withSvnFile } from './svnArgs';
import { parseXml, ParsedStatusFile } from './svnStatusParser';
import type { SvnService } from './svnService';

export type IgnoreAction = 'ignore' | 'unignore' | 'untrack';

export function validateIgnorePath(file: string) {
  if (file.split(path.sep).some((part) => ['.svn', '.svn-logs'].includes(part.toLowerCase())))
    throw new Error('不能忽略 SVN 管理目录或插件日志目录');
}

/** svn:ignore 按行匹配文件名，通配字符要作为字面量写入。 */
function exactPattern(file: string) {
  return path.basename(file).replace(/[\\*?\[]/g, (c) => (c === '\\' ? '\\\\' : '[' + c + ']'));
}

async function readIgnore(svn: SvnService, dir: string, base = false) {
  const args = ['proplist', '--xml', '--verbose', '--depth', 'empty', ...(base ? ['-r', 'BASE'] : []), '.'];
  const xml = parseXml(await svn.executeSvnCommand(args, dir));
  if (xml.documentElement?.nodeName !== 'properties') throw new Error('无法识别 SVN 属性结果');
  const rule = Array.from(xml.getElementsByTagName('property')).find(
    (p) => p.getAttribute('name') === 'svn:ignore'
  );
  if (rule?.hasAttribute('encoding')) throw new Error('无法解析已有的 SVN 忽略规则，已保留原属性');
  return rule?.textContent ?? '';
}

async function writeIgnore(svn: SvnService, parent: string, value: string) {
  if (!value) return svn.executeSvnCommand(['propdel', 'svn:ignore', '.'], parent);
  return withSvnFile(value, (file) =>
    svn.executeSvnCommand(['propset', 'svn:ignore', '--encoding', 'UTF-8', '--file', file, '.'], parent)
  );
}

/** 只为真正的忽略属性变更和保留本地内容的删除放行，不能放行其他被过滤的修改。 */
export async function ignoreChanges(svn: SvnService, entries: ParsedStatusFile[], root: string) {
  const retained = new Set<string>();
  const rules = new Map<string, Set<string>>();
  for (const entry of entries) {
    const file = entry.path;
    if (svn.filterService.isLocallyIgnored(file, root)) continue;
    if (['normal', 'added'].includes(entry.item) && entry.props === 'modified' && !entry.copied) {
      if (!(await fs.lstat(file)).isDirectory()) continue;
      if ((await readIgnore(svn, file)) !== (await readIgnore(svn, file, true))) retained.add(file);
    } else if (entry.type === 'deleted' && !entry.movedTo) {
      if (!(await fs.lstat(file).catch(() => undefined))) continue;
      const parent = path.dirname(file);
      if (!rules.has(parent)) rules.set(parent, new Set((await readIgnore(svn, parent)).split(/\r?\n/)));
      if (rules.get(parent)!.has(exactPattern(file))) retained.add(file);
    }
  }
  return retained;
}

/** 调用方已取得工作副本写锁，同一父目录的规则始终按最新内容修改。 */
export async function changeSharedIgnore(svn: SvnService, root: string, file: string, action: IgnoreAction) {
  validateIgnorePath(file);
  if (!inside(root, file) || !path.relative(root, file)) throw new Error('不能对工作副本根目录设置团队忽略');
  if (/[\r\n]/.test(file)) throw new Error('团队忽略规则不支持含换行符的路径');
  const parent = path.dirname(file);
  const physicalParent = path.resolve(await fs.realpath(root), path.relative(root, parent));
  if (path.relative(physicalParent, await fs.realpath(parent)))
    throw new Error('不能通过符号链接修改其他目录的属性');
  if (action === 'untrack' && svn.filterService.isLocallyIgnored(file, root))
    throw new Error('请先取消该路径或上级目录的本地忽略，以便核对删除变更');
  const args = [
    'status',
    '--xml',
    '--no-ignore',
    '--verbose',
    '--ignore-externals',
    '--depth',
    'empty',
    '--',
    svnTarget(parent),
    svnTarget(file)
  ];
  const xml = parseXml(await svn.executeSvnCommand(args, root));
  const statuses = new Map(
    Array.from(xml.getElementsByTagName('entry')).map((node) => {
      const state = node.getElementsByTagName('wc-status').item(0);
      if (state?.getAttribute('file-external') === 'true') throw new Error('不能更改外部文件的忽略规则');
      if (action === 'untrack' && (state?.hasAttribute('moved-from') || state?.hasAttribute('moved-to')))
        throw new Error('请先处理移动变更，再停止版本控制');
      const conflict =
        state?.getAttribute('tree-conflicted') === 'true' || state?.getAttribute('props') === 'conflicted';
      const item = conflict ? 'conflicted' : state?.getAttribute('item');
      return [path.resolve(root, node.getAttribute('path') || '.'), item];
    })
  );
  const status = statuses.get(file);
  if (!['normal', 'added', 'modified'].includes(statuses.get(parent) || '') || !status)
    throw new Error('请先确认父目录已纳入版本控制且无冲突，或使用仅本地忽略');
  if (action === 'ignore' && !['unversioned', 'ignored', 'deleted'].includes(status))
    throw new Error('该路径已受版本控制，请使用仅本地忽略，或单独执行停止版本控制并保留本地文件');
  if (action === 'untrack' && !['normal', 'modified', 'added'].includes(status))
    throw new Error('只能对已托管且无冲突的文件或文件夹停止版本控制');
  if (action === 'untrack' && (await fs.lstat(file)).isDirectory()) {
    // keep-local 对整个目录生效，不能把未解决的冲突或移动拆成另一组删除。
    const children = await svn.status(file, false);
    if (children.some((entry) => entry.type === 'conflict')) throw new Error('请先解决目录内的冲突');
    if (children.some((entry) => entry.movedFrom || entry.movedTo))
      throw new Error('请先处理目录内的移动变更');
    if (svn.filterService.hasLocalIgnoreBelow(file))
      throw new Error('请先取消目录内的本地忽略，以便核对删除变更');
  }
  const name = path.basename(file);
  const pattern = exactPattern(file);
  const before = await readIgnore(svn, parent);
  const lines = before.split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  const exists = lines.includes(pattern);
  const remove = action === 'unignore';
  if (remove && !exists) return '“' + name + '”没有单独的团队忽略规则，其他通配规则保持不变';
  if (action === 'ignore' && exists) return '“' + name + '”已在团队忽略列表中';
  if (remove || !exists) {
    const next = remove ? lines.filter((line) => line !== pattern) : [...lines, pattern];
    await writeIgnore(svn, parent, next.length ? next.join('\n') + '\n' : '');
  }
  if (action === 'untrack') {
    try {
      await svn.executeSvnCommand(['delete', '--keep-local', '--', svnTarget(file)], parent);
    } catch (error) {
      if (!exists) await writeIgnore(svn, parent, before);
      throw error;
    }
    return (
      '已保留“' + name + '”的本地内容。请核对并提交父目录属性' + (status === 'added' ? '。' : '和删除变更。')
    );
  }
  return '已' + (remove ? '取消' : '设置') + '“' + name + '”的团队忽略。提交父目录属性后，团队更新即可生效。';
}
