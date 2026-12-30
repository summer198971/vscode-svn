import { settings, snapshotScheme } from './extensionIdentity';
import * as vscode from 'vscode';
import * as path from 'path';
import { promises as fs } from 'fs';
import * as iconv from 'iconv-lite';
import { TextDecoder } from 'util';
import { SvnService } from './svnService';
import { svnTarget } from './svnArgs';
import { ParsedStatusFile } from './svnStatusParser';

/** 元数据按 UTF-8 读取，文件正文依据编辑器配置或实际字节解码。 */
export function decodeFile(data: Buffer, file: string) {
  const config = settings();
  const fixed = config.get<string>('defaultFileEncoding', 'auto');
  const opened = vscode.workspace.textDocuments.find((doc) => doc.uri.fsPath === file) as
    | (vscode.TextDocument & { encoding?: string })
    | undefined;
  const preferred =
    opened?.encoding || vscode.workspace.getConfiguration('files', vscode.Uri.file(file)).get<string>('encoding');
  const bom =
    data[0] === 255 && data[1] === 254
      ? 'utf16le'
      : data[0] === 254 && data[1] === 255
        ? 'utf16be'
        : data.subarray(0, 3).equals(Buffer.from([239, 187, 191]))
          ? 'utf8'
          : '';
  if (!bom && data.subarray(0, 8192).includes(0))
    return { text: '二进制文件，共 ' + data.length + ' 字节', encoding: 'binary' };
  let encoding = bom || (fixed !== 'auto' ? fixed : opened?.encoding || '');
  if (!encoding && config.get('enableEncodingDetection', true)) {
    const fallbacks = config.get<string[]>('encodingFallbacks', ['utf8', 'gbk', 'gb2312', 'big5']);
    for (const candidate of [preferred || 'utf8', 'utf8', ...fallbacks]) {
      if (!iconv.encodingExists(candidate)) continue;
      try {
        new TextDecoder(candidate, { fatal: true }).decode(data);
        encoding = candidate;
        break;
      } catch {
        /* 继续尝试配置的下一种编码。 */
      }
    }
  }
  encoding = encoding || preferred || 'utf8';
  if (encoding === 'utf8bom' || !iconv.encodingExists(encoding)) encoding = 'utf8';
  return { text: iconv.decode(data, encoding), encoding };
}

/** SVN 差异头使用命令环境编码，正文沿用文件原始编码。 */
export function decodeDiff(data: Buffer, file: string) {
  const start = data.indexOf(Buffer.from('\n@@ '));
  if (start < 0) return decodeFile(data, file);
  const header = data.subarray(0, start + 1).toString('utf8');
  const body = decodeFile(data.subarray(start + 1), file);
  return { encoding: body.encoding, text: header + body.text };
}

export async function mapLimited<T, R>(items: T[], fn: (item: T) => Promise<R>, limit = 4) {
  const result: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        result[i] = await fn(items[i]);
      }
    })
  );
  return result;
}

/** 每次对比独立分配只读 URI，关闭文档时释放内容。 */
const snapshots = new Map<string, string>();
let serial = 0;
export function registerDiffDocuments(context: vscode.ExtensionContext) {
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(snapshotScheme, {
      provideTextDocumentContent: (uri) => snapshots.get(uri.toString())
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => snapshots.delete(doc.uri.toString()))
  );
}
export function snapshot(file: string, version: string, content: Buffer) {
  const uri = vscode.Uri.file(file).with({ scheme: snapshotScheme, query: version + '-' + ++serial });
  snapshots.set(uri.toString(), decodeFile(content, file).text);
  return uri;
}

export class SvnDiffProvider {
  constructor(private readonly svnService: SvnService) {}
  async getDiff(file: string) {
    const stat = await fs.lstat(file).catch(() => undefined);
    const cwd = stat?.isDirectory() ? file : path.dirname(file);
    try {
      // 本地工作副本的 diff 使用字面路径，不解析末尾的定位版本标记。
      const raw = await this.svnService.executeSvnBytes(['diff', '--depth', 'empty', '--', file], cwd);
      const decoded = decodeDiff(raw, file);
      return (settings().get('showEncodingInfo', false) ? '编码 ' + decoded.encoding + '\n' : '') + decoded.text;
    } catch (error) {
      if (!stat?.isFile() || (await this.svnService.getFileStatus(file)) !== '未版本控制') throw error;
      return this.newFile(file);
    }
  }
  private async newFile(file: string) {
    const handle = await fs.open(file, 'r');
    try {
      const data = Buffer.alloc(50001);
      const { bytesRead } = await handle.read(data, 0, data.length, 0);
      const decoded = decodeFile(data.subarray(0, bytesRead), file);
      return decoded.text + (bytesRead === data.length ? '\n[新增文件内容已截断]' : '');
    } finally {
      await handle.close();
    }
  }
  async collectDiffs(entries: ParsedStatusFile[], cwd: string) {
    const result = new Map<string, string>();
    const groups: ParsedStatusFile[][] = [];
    let size = 0;
    for (const entry of entries) {
      if (entry.type === 'unversioned') continue;
      if (!groups.length || groups[groups.length - 1].length >= 64 || size + entry.path.length > 20000) {
        groups.push([]);
        size = 0;
      }
      groups[groups.length - 1].push(entry);
      size += entry.path.length + 4;
    }
    await mapLimited(groups, async (group) => {
      const args = ['diff', '--depth', 'empty', '--', ...group.map((f) => f.path)];
      try {
        const bytes = await this.svnService.executeSvnBytes(args, cwd);
        const sections = bytes.toString('latin1').split(/(?=^Index: )/m);
        for (const section of sections) {
          const data = Buffer.from(section, 'latin1');
          const name = data.subarray(7, data.indexOf(10)).toString('utf8').replace(/\r$/, '');
          const file = path.resolve(cwd, name);
          if (group.some((e) => e.path === file)) result.set(file, decodeDiff(data, file).text);
        }
      } catch {
        /* 无法批量读取时，仅对当前批次逐个回退。 */
      }
    });
    return mapLimited(entries, async (entry) => {
      let text = result.get(entry.path);
      if (text === undefined) {
        try {
          text =
            entry.type === 'unversioned'
              ? entry.directory
                ? '新增目录'
                : await this.newFile(entry.path)
              : await this.getDiff(entry.path);
        } catch {
          text = '[仅文件名，差异读取失败]';
        }
      }
      return '文件: ' + entry.displayName + ' (' + entry.status + ')\n' + (text || '[仅文件名，无文本差异]');
    });
  }
  async hasChanges(file: string) {
    return (await this.svnService.getFileStatus(file)) !== '无修改';
  }
  async showDiff(file: string) {
    const base = await this.svnService.getFileContent(svnTarget(file), path.dirname(file));
    await vscode.commands.executeCommand(
      'vscode.diff',
      snapshot(file, 'BASE', base),
      vscode.Uri.file(file),
      path.basename(file) + ' · 基线与工作副本'
    );
    return true;
  }
}
