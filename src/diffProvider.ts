import { settings, snapshotScheme } from './extensionIdentity';
import * as vscode from 'vscode';
import * as path from 'path';
import { constants, promises as fs } from 'fs';
import * as iconv from 'iconv-lite';
import { TextDecoder } from 'util';
import { SvnService } from './svnService';
import { inside, svnTarget } from './svnArgs';
import { existingDirectory } from './svnWorkspace';
import { ParsedStatusFile } from './svnStatusParser';

/** 元数据按 UTF-8 读取，文件正文依据编辑器配置或实际字节解码。 */
export function decodeFile(data: Buffer, file: string) {
  const config = settings();
  const fixed = config.get<string>('defaultFileEncoding', 'auto');
  const opened = vscode.workspace.textDocuments.find((doc) => doc.uri.fsPath === file) as
    | (vscode.TextDocument & { encoding?: string })
    | undefined;
  const preferred =
    opened?.encoding ||
    vscode.workspace.getConfiguration('files', vscode.Uri.file(file)).get<string>('encoding');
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

interface DiffPreview {
  directory?: boolean;
  notice?: string;
  diff?: string;
  truncated?: boolean;
}

const previewLimit = 512 * 1024;
const previewLines = 3000;

/** 预览和生成日志共用同一读取范围，不能沿链接读取目标文件。 */
async function readNewFile(file: string, limit: number) {
  if (!(await fs.lstat(file)).isFile()) return;
  const handle = await fs.open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  );
  try {
    if (!(await handle.stat()).isFile()) return;
    const data = Buffer.alloc(limit + 1);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    return data.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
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
      return (
        (settings().get('showEncodingInfo', false) ? '编码 ' + decoded.encoding + '\n' : '') + decoded.text
      );
    } catch (error) {
      if (!stat || stat.isDirectory() || (await this.svnService.getFileStatus(file)) !== '未版本控制')
        throw error;
      return this.newFile(file);
    }
  }
  private async newFile(file: string) {
    const data = await readNewFile(file, 50000);
    if (!data) return '[仅文件名，跳过符号链接或特殊文件]';
    const decoded = decodeFile(data.subarray(0, 50000), file);
    return decoded.text + (data.length > 50000 ? '\n[新增文件内容已截断]' : '');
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
  /** 预览只读取当前节点。目录只能查看自身属性，避免带出未选中的后代。 */
  async preview(folder: string, entry: ParsedStatusFile): Promise<DiffPreview> {
    const file = entry.path;
    if (!inside(folder, file)) throw new Error('预览路径不在本次提交目录中');
    const stat = await fs.lstat(file).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    const directory = entry.directory || stat?.isDirectory();
    if (entry.type === 'missing')
      return { notice: '本地路径已丢失，提交前将确认是否从仓库删除，也可选择恢复。' };
    if (
      directory &&
      (entry.type === 'unversioned' || (entry.type === 'added' && entry.props !== 'modified'))
    ) {
      return { directory: true, notice: '新增目录。请在清单中勾选需要一起提交的文件。' };
    }
    const unversioned = entry.type === 'unversioned';
    let data: Buffer;
    if (unversioned) {
      const content = await readNewFile(file, previewLimit);
      if (!content) return { notice: '此路径无法预览，请检查文件状态。' };
      data = content;
    } else {
      data = await this.svnService.executeSvnBytes(
        ['diff', '--internal-diff', '--depth', 'empty', '--', file],
        await existingDirectory(folder)
      );
    }
    if (!data.length)
      return { directory, notice: unversioned ? '这是一个空文件。' : '没有可显示的文本差异。' };
    const decoded = (unversioned ? decodeFile : decodeDiff)(data.subarray(0, previewLimit), file);
    if (decoded.encoding === 'binary') return { notice: '二进制文件不支持文本预览。' };
    const lines = decoded.text.replace(/\r?\n$/, '').split(/\r?\n/, previewLines + 1);
    const shown = lines.slice(0, previewLines);
    const diff = unversioned
      ? '@@ -0,0 +1,' + shown.length + ' @@\n' + shown.map((line) => '+' + line).join('\n')
      : shown.join('\n');
    return {
      directory,
      diff,
      truncated: data.length > previewLimit || lines.length > previewLines,
      notice: settings().get('showEncodingInfo', false) ? '编码 ' + decoded.encoding : undefined
    };
  }

  async showDiff(target: string | ParsedStatusFile) {
    const entry = typeof target === 'string' ? undefined : target;
    const file = typeof target === 'string' ? target : target.path;
    const removed = entry?.type === 'deleted' || entry?.type === 'missing';
    if (entry?.directory || (!removed && !(await fs.lstat(file)).isFile())) {
      throw new Error('请在面板中预览目录或链接变更');
    }
    const added = entry?.type === 'unversioned' || (entry?.type === 'added' && !entry.copied);
    const base = added
      ? Buffer.alloc(0)
      : await this.svnService.getFileContent(svnTarget(file), await existingDirectory(path.dirname(file)));
    await vscode.commands.executeCommand(
      'vscode.diff',
      snapshot(file, added ? '新增' : 'BASE', base),
      removed ? snapshot(file, '删除', Buffer.alloc(0)) : vscode.Uri.file(file),
      path.basename(file) + (removed ? ' · 基线与删除结果' : ' · 基线与工作副本')
    );
    return true;
  }
}
