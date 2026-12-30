import * as path from 'path';
import { svnTarget } from './svnArgs';
import { SvnService } from './svnService';
import { parseXml } from './svnStatusParser';
import { existingDirectory } from './svnWorkspace';

export interface HistoryFilter {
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
  source?: string;
  sourceRevision?: string;
}
export interface LogEntry {
  revision: string;
  author: string;
  message: string;
  date: string;
  paths: LogPath[];
}

export async function revisionInfo(svn: SvnService, target: string, remote = false) {
  const cwd = await existingDirectory(target);
  const xml = parseXml(
    await svn.executeSvnCommand(['info', '--xml', ...(remote ? ['-r', 'HEAD'] : []), '--', svnTarget(target)], cwd)
  );
  const get = (tag: string) => xml.getElementsByTagName(tag).item(0);
  const directory = get('entry')?.getAttribute('kind') === 'dir';
  const revision = get('entry')?.getAttribute('revision') || '';
  let base = revision;
  if (directory && !remote) {
    const status = parseXml(
      await svn.executeSvnCommand(['status', '--ignore-externals', '--xml', '-v', '--', svnTarget(target)], cwd)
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
  const relative = decodeURIComponent((get('relative-url')?.textContent || '^/').replace(/^\^/, ''));
  return {
    cwd,
    base,
    directory,
    relative,
    changed: get('commit')?.getAttribute('revision') || '未知',
    uuid: get('uuid')?.textContent || '',
    root: get('root')?.textContent || ''
  };
}

export async function remoteChanges(svn: SvnService, target: string) {
  const cwd = await existingDirectory(target);
  const xml = parseXml(
    await svn.executeSvnCommand(['status', '-u', '--xml', '--ignore-externals', '--', svnTarget(target)], cwd)
  );
  return Array.from(xml.getElementsByTagName('entry'))
    .filter((e) => {
      const repo = e.getElementsByTagName('repos-status').item(0);
      return repo && ['item', 'props'].some((k) => !['none', 'normal', ''].includes(repo.getAttribute(k) || ''));
    })
    .map((e) => path.relative(cwd, e.getAttribute('path') || '') || '.');
}

/** 同一筛选条件的页码以实际扫描的最后一个版本为准。 */
export class HistoryQuery {
  private ranges: { high: string; low: string }[] = [];
  private start = -Infinity;
  private end = Infinity;
  private buffer: LogEntry[] = [];
  private seen = new Set<string>();
  constructor(readonly filter: HistoryFilter = {}) {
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
      const date = (value: number) => '{' + new Date(value).toISOString() + '}';
      this.ranges = [
        { high: isFinite(this.end) ? date(this.end) : 'HEAD', low: isFinite(this.start) ? date(this.start) : '1' }
      ];
    } else if (filter.revision?.trim()) {
      this.ranges = filter.revision
        .split(',')
        .map((part) => {
          if (!/^\d+(:\d+)?$/.test(part.trim())) throw new Error('请输入数字版本号或版本范围');
          const pair = part.trim().split(':').map(Number);
          return { high: String(Math.max(...pair)), low: String(Math.min(...pair)) };
        })
        .sort((a, b) => Number(b.high) - Number(a.high));
    } else this.ranges = [{ high: 'HEAD', low: '1' }];
  }
  get more() {
    return !!(this.ranges.length || this.buffer.length);
  }
  async next(svn: SvnService, target: string, cwd: string, limit = 50, signal?: AbortSignal) {
    while (this.buffer.length <= limit && this.ranges.length) {
      const range = this.ranges[0];
      const batch = Math.max(50, limit + 1);
      const xml = parseXml(
        await svn.executeSvnCommand(
          ['log', '--xml', '-v', '-l', String(batch), '-r', range.high + ':' + range.low, '--', svnTarget(target)],
          cwd,
          true,
          signal
        )
      );
      const entries = Array.from(xml.getElementsByTagName('logentry'));
      for (const node of entries) {
        const revision = node.getAttribute('revision')!;
        if (this.seen.has(revision)) continue;
        this.seen.add(revision);
        const get = (name: string) => node.getElementsByTagName(name).item(0)?.textContent || '';
        const time = Date.parse(get('date')),
          author = get('author'),
          message = get('msg');
        if (
          time < this.start ||
          time >= this.end ||
          !author.toLowerCase().includes((this.filter.author || '').toLowerCase()) ||
          !message.toLowerCase().includes((this.filter.content || '').toLowerCase())
        )
          continue;
        const paths = Array.from(node.getElementsByTagName('path')).map((p) => ({
          path: p.textContent || '',
          action: p.getAttribute('action') || '',
          kind: p.getAttribute('kind') || '',
          source: p.getAttribute('copyfrom-path') || undefined,
          sourceRevision: p.getAttribute('copyfrom-rev') || undefined
        }));
        this.buffer.push({ revision, author, message, date: new Date(time).toLocaleString(), paths });
      }
      const tail = entries[entries.length - 1];
      const last = Number(tail?.getAttribute('revision'));
      const atStart =
        tail && Date.parse(tail.getElementsByTagName('date').item(0)?.textContent || '') <= this.start;
      if (entries.length < batch || atStart || last <= 1 || last <= Number(range.low)) this.ranges.shift();
      else range.high = String(last - 1);
    }
    return this.buffer.splice(0, limit);
  }
}
