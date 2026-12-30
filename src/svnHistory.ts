import * as path from 'path';
import { svnTarget } from './svnArgs';
import { SvnService } from './svnService';
import { parseXml } from './svnStatusParser';
import { existingDirectory } from './svnWorkspace';

export interface HistoryFilter {
  scope?: string;
  path?: string;
  revision?: string;
  author?: string;
  content?: string;
  startDate?: string;
  endDate?: string;
  useDate?: boolean;
}
export interface LogPath {
  path: string;
  action: string;
  kind: string;
  properties: boolean;
  source?: string;
  sourceRevision?: string;
}
export interface LogEntry {
  revision: string;
  author: string;
  message: string;
  date: string;
  paths: LogPath[];
  scope: string;
}

export async function revisionInfo(svn: SvnService, target: string, remote = false, signal?: AbortSignal) {
  const cwd = await existingDirectory(target);
  const xml = parseXml(
    await svn.executeSvnCommand(
      ['info', '--xml', ...(remote ? ['-r', 'HEAD'] : []), '--', svnTarget(target)],
      cwd,
      true,
      signal
    )
  );
  const get = (tag: string) => xml.getElementsByTagName(tag).item(0);
  const directory = get('entry')?.getAttribute('kind') === 'dir';
  const revision = get('entry')?.getAttribute('revision') || '';
  let base = revision;
  if (directory && !remote) {
    const status = parseXml(
      await svn.executeSvnCommand(
        ['status', '--ignore-externals', '--xml', '-v', '--', svnTarget(target)],
        cwd,
        true,
        signal
      )
    );
    let min = Number(revision),
      max = min;
    for (const wc of Array.from(status.getElementsByTagName('wc-status'))) {
      const rev = wc.getAttribute('revision');
      if (rev && /^\d+$/.test(rev)) {
        min = Math.min(min, +rev);
        max = Math.max(max, +rev);
      }
    }
    if (min !== max) base = min + '–' + max;
  }
  const root = get('root')?.textContent || '';
  const url = get('url')?.textContent;
  if (!root || !url) throw new Error('无法确定当前工作副本的仓库路径');
  const relative = decodeURIComponent(
    get('relative-url')?.textContent?.replace(/^\^/, '') || url.slice(root.length) || '/'
  );
  return {
    cwd,
    revision,
    base,
    directory,
    relative,
    changed: get('commit')?.getAttribute('revision') || '未知',
    uuid: get('uuid')?.textContent || '',
    root
  };
}

export async function remoteChanges(svn: SvnService, target: string, signal?: AbortSignal) {
  const cwd = await existingDirectory(target);
  const xml = parseXml(
    await svn.executeSvnCommand(
      ['status', '-u', '--xml', '--ignore-externals', '--', svnTarget(target)],
      cwd,
      true,
      signal
    )
  );
  return Array.from(xml.getElementsByTagName('entry'))
    .filter((e) => {
      const repo = e.getElementsByTagName('repos-status').item(0);
      return (
        repo && ['item', 'props'].some((k) => !['none', 'normal', ''].includes(repo.getAttribute(k) || ''))
      );
    })
    .map((e) => path.relative(cwd, e.getAttribute('path') || '') || '.');
}

export type RevisionInfo = Awaited<ReturnType<typeof revisionInfo>>;

export function repositoryUrl(root: string, file: string) {
  return root.replace(/\/$/, '') + file.split('/').map(encodeURIComponent).join('/');
}

function within(file: string, folder: string) {
  return folder === '/' || file === folder || file.startsWith(folder + '/');
}

/** 复制整个目录并同时修改子文件时，子文件的旧版本由最近的复制祖先决定。 */
export function copyOrigin(paths: LogPath[], file: string) {
  let origin: LogPath | undefined;
  for (const item of paths) {
    if (
      item.source &&
      item.sourceRevision &&
      within(file, item.path) &&
      (!origin || item.path.length > origin.path.length)
    ) {
      origin = item;
    }
  }
  if (origin)
    return {
      path: origin.source!.replace(/\/$/, '') + file.slice(origin.path.length) || '/',
      revision: origin.sourceRevision!
    };
}

/** 只列出项目顶层及标准分支、标签目录，各目录独立返回，避免个别无权限的目录阻塞日志。 */
export async function listScopes(
  svn: SvnService,
  info: RevisionInfo,
  add: (paths: string[]) => void,
  signal?: AbortSignal
) {
  const base = info.relative.match(/^(.*?)\/(?:trunk|branches|tags)(?:\/|$)/)?.[1] ?? '';
  async function list(folder: string) {
    const target = repositoryUrl(info.root, folder || '/') + '@HEAD';
    const xml = parseXml(
      await svn.executeSvnCommand(['list', '--xml', '--', target], info.cwd, true, signal)
    );
    if (xml.documentElement?.nodeName !== 'lists') throw new Error('无法识别仓库目录');
    return Array.from(xml.getElementsByTagName('entry'))
      .filter((entry) => entry.getAttribute('kind') === 'dir')
      .map((entry) => folder + '/' + entry.getElementsByTagName('name').item(0)?.textContent);
  }
  const folders = await list(base);
  const groups = folders.filter((folder) => folder === base + '/branches' || folder === base + '/tags');
  add(folders.filter((folder) => !groups.includes(folder)));
  await Promise.all(groups.map(async (folder) => add(await list(folder))));
}

interface RevisionRange {
  high: string;
  low: string;
  scope?: string;
}

function revisionRanges(value: string) {
  const ranges = value
    .split(',')
    .map((part) => {
      const match = /^r?(\d+)(?:\s*[:-]\s*r?(\d+))?$/i.exec(part.trim());
      if (!match) throw new Error('请输入数字版本号或版本范围');
      const pair = [Number(match[1]), Number(match[2] || match[1])];
      if (pair.some((r) => !Number.isSafeInteger(r) || r < 1)) throw new Error('请输入有效的修订号');
      return { high: Math.max(...pair), low: Math.min(...pair) };
    })
    .sort((a, b) => b.high - a.high);
  const merged: typeof ranges = [];
  for (const range of ranges) {
    const prev = merged[merged.length - 1];
    if (prev && range.high >= prev.low) prev.low = Math.min(range.low, prev.low);
    else merged.push(range);
  }
  return merged.map(({ high, low }) => ({ high: String(high), low: String(low) }));
}

/** 同一筛选条件的页码以实际扫描的最后一个版本为准。 */
export class HistoryQuery {
  private ranges: RevisionRange[];
  private start = -Infinity;
  private end = Infinity;
  private buffer: LogEntry[] = [];
  readonly scope: string;
  readonly remote: boolean;
  constructor(
    readonly filter: HistoryFilter = {},
    private readonly info?: RevisionInfo
  ) {
    this.scope = filter.scope || info?.relative || '/';
    this.remote = !!info && this.scope !== info.relative;
    if (filter.useDate) {
      const day = (value: string) => new Date(value + 'T00:00:00');
      if (filter.startDate) this.start = day(filter.startDate).getTime();
      if (filter.endDate) {
        const end = day(filter.endDate);
        this.end = end.setDate(end.getDate() + 1);
      }
      if (!filter.startDate && !filter.endDate) {
        const now = new Date();
        now.setHours(0, 0, 0, 0);
        this.start = now.setDate(now.getDate() - 2);
      }
      if (!(this.start < this.end)) throw new Error('请输入有效的日期范围');
    }
    const date = (value: number) => '{' + new Date(value).toISOString() + '}';
    this.ranges = filter.revision?.trim()
      ? revisionRanges(filter.revision)
      : [
          {
            high: isFinite(this.end) ? date(this.end) : 'HEAD',
            low: isFinite(this.start) ? date(this.start) : '1'
          }
        ];
  }
  get more() {
    return !!(this.ranges.length || this.buffer.length);
  }
  private matches(time: number, author: string, message: string, paths: LogPath[]) {
    const needle = this.filter.path?.trim();
    return (
      (!this.filter.useDate || (time >= this.start && time < this.end)) &&
      author.toLowerCase().includes((this.filter.author || '').toLowerCase()) &&
      message.toLowerCase().includes((this.filter.content || '').toLowerCase()) &&
      (!needle ||
        paths.some((item) =>
          needle.startsWith('/')
            ? within(item.path, needle.replace(/\/+$/, '') || '/')
            : item.path.toLowerCase().includes(needle.toLowerCase())
        ))
    );
  }
  async next(
    svn: SvnService,
    target: string,
    cwd: string,
    limit = 50,
    signal?: AbortSignal,
    maxBatches = Infinity
  ) {
    const location = this.remote ? repositoryUrl(this.info!.root, this.scope) + '@HEAD' : svnTarget(target);
    while (this.buffer.length <= limit && this.ranges.length && maxBatches-- > 0) {
      const range = this.ranges[0];
      const batch = Math.max(50, limit + 1);
      const read = (high: string, low = range.low) =>
        svn.executeSvnCommand(
          ['log', '--xml', '-v', '-l', String(batch), '-r', high + ':' + low, '--', location],
          cwd,
          true,
          signal
        );
      let data: string;
      try {
        data = await read(range.high);
      } catch (error) {
        // 远端已删除本地节点时从基线向前查，避免颠倒版本区间后向已删除的方向查询。
        const base = Number(this.info?.revision);
        const afterBase = range.high === 'HEAD' || range.high.startsWith('{') || Number(range.high) > base;
        if (!this.remote && base > 0 && afterBase && /E160013|E195012|E170000/.test(String(error))) {
          if (Number(range.low) > base) {
            this.ranges.shift();
            continue;
          }
          data = await read('BASE', range.low.startsWith('{') ? '1' : range.low);
        } else if (/E195012/.test(String(error)) && range.high !== 'HEAD') {
          this.ranges.shift();
          continue;
        } else throw error;
      }
      const xml = parseXml(data);
      if (xml.documentElement?.nodeName !== 'log') throw new Error('无法识别 SVN 日志');
      const entries = Array.from(xml.getElementsByTagName('logentry'));
      // 直接跳到复制前的日期或版本时，先定位当时的仓库路径，之后顺着复制链翻页。
      if (!range.scope && range.high !== 'HEAD' && this.scope !== '/' && entries.length) {
        const revision = entries[0].getAttribute('revision')!;
        const info = parseXml(
          await svn.executeSvnCommand(['info', '--xml', '-r', revision, '--', location], cwd, true, signal)
        );
        const relative = info.getElementsByTagName('relative-url').item(0)?.textContent;
        if (relative) range.scope = decodeURIComponent(relative.replace(/^\^/, ''));
      }
      let scope = range.scope || this.scope;
      let next = Infinity;
      for (const node of entries) {
        const revision = node.getAttribute('revision')!;
        const get = (name: string) => node.getElementsByTagName(name).item(0)?.textContent || '';
        const date = get('date'),
          author = get('author'),
          message = get('msg');
        const paths = Array.from(node.getElementsByTagName('path')).map((p) => ({
          path: p.textContent || '',
          action: p.getAttribute('action') || '',
          kind: p.getAttribute('kind') || '',
          properties:
            p.getAttribute('prop-mods') === 'true' ||
            (p.getAttribute('action') === 'M' && p.getAttribute('prop-mods') !== 'false'),
          source: p.getAttribute('copyfrom-path') || undefined,
          sourceRevision: p.getAttribute('copyfrom-rev') || undefined
        }));
        if (Number(revision) > 0 && this.matches(Date.parse(date), author, message, paths)) {
          this.buffer.push({ revision, author, message, date, paths, scope });
        }
        const origin = copyOrigin(paths, scope);
        scope = origin?.path || scope;
        next = origin ? Number(origin.revision) : Number(revision) - 1;
      }
      const tail = entries[entries.length - 1];
      const atStart =
        tail && Date.parse(tail.getElementsByTagName('date').item(0)?.textContent || '') <= this.start;
      if (entries.length < batch || atStart || next < 1 || next < Number(range.low)) this.ranges.shift();
      else {
        range.high = String(next);
        range.scope = scope;
      }
    }
    return this.buffer.splice(0, limit);
  }
}
