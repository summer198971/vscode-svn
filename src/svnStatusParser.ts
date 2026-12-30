import * as path from 'path';
import { DOMParser, onErrorStopParsing } from '@xmldom/xmldom';

export interface ParsedStatusFile {
  path: string;
  displayName: string;
  type:
    | 'modified'
    | 'added'
    | 'deleted'
    | 'unversioned'
    | 'conflict'
    | 'missing'
    | 'replaced'
    | 'obstructed'
    | 'unknown';
  status: string;
  item: string;
  props: string;
  treeConflicted: boolean;
  changelist?: string;
  movedFrom?: string;
  movedTo?: string;
  copied?: boolean;
  fileExternal?: boolean;
  directory?: boolean;
}

export function parseXml(source: string) {
  return new DOMParser({ onError: onErrorStopParsing }).parseFromString(source, 'application/xml');
}

const labels = {
  modified: ['M', '已修改'],
  added: ['A', '已添加'],
  deleted: ['D', '已删除'],
  unversioned: ['?', '未版本控制'],
  conflict: ['C', '冲突'],
  missing: ['!', '丢失'],
  replaced: ['R', '已替换'],
  obstructed: ['~', '类型变更'],
  unknown: ['', '未知状态']
};

export function statusLabel(file: ParsedStatusFile): string {
  return file.item === 'normal' && file.type === 'modified' ? '属性已修改' : labels[file.type][1];
}

/** 保留各列原始语义，移动信息相对于查询目标解析。 */
export function parseSvnStatusOutput(source: string, folder: string): ParsedStatusFile[] {
  const result: ParsedStatusFile[] = [];
  const xml = parseXml(source);
  if (xml.documentElement?.nodeName !== 'status') throw new Error('无法识别 SVN 状态结果');
  for (const entry of Array.from(xml.getElementsByTagName('entry'))) {
    const wc = entry.getElementsByTagName('wc-status').item(0);
    const name = entry.getAttribute('path');
    if (!wc || !name) continue;
    const item = wc.getAttribute('item') || 'unknown';
    const props = wc.getAttribute('props') || 'none';
    const treeConflicted = wc.getAttribute('tree-conflicted') === 'true';
    let type: ParsedStatusFile['type'];
    if (treeConflicted || item === 'conflicted' || props === 'conflicted') type = 'conflict';
    else if (item === 'normal' && props === 'modified') type = 'modified';
    else if (['normal', 'none', 'ignored', 'external'].includes(item)) continue;
    else if (Object.prototype.hasOwnProperty.call(labels, item)) type = item as ParsedStatusFile['type'];
    else type = 'unknown';
    const absolute = path.resolve(folder, name);
    const parent = entry.parentNode;
    const moved = (key: string) => {
      const value = wc.getAttribute(key);
      return value ? path.resolve(folder, value) : undefined;
    };
    result.push({
      path: absolute,
      displayName: path.relative(folder, absolute) || '.',
      type,
      status: labels[type][0],
      item,
      props,
      treeConflicted,
      copied: wc.getAttribute('copied') === 'true',
      fileExternal: wc.getAttribute('file-external') === 'true',
      movedFrom: moved('moved-from'),
      movedTo: moved('moved-to'),
      changelist:
        parent?.nodeName === 'changelist' ? entry.parentElement?.getAttribute('name') || undefined : undefined
    });
  }
  return result;
}
