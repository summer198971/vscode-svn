import * as path from 'path';
import { promises as fs } from 'fs';
import * as os from 'os';

/** 仅用于未指定定位版本的目标，工作目录始终保留原始路径。 */
export function svnTarget(target: string): string {
  return target.includes('@') ? target + '@' : target;
}

export function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

/** 消息文件和路径清单均按本次操作隔离，异常时也清理。 */
export async function withSvnFile<T>(content: string, run: (file: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vscode-svn-'));
  const file = path.join(dir, 'input.txt');
  try {
    await fs.writeFile(file, content, 'utf8');
    return await run(file);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function withTargets<T>(files: string[], run: (args: string[]) => Promise<T>): Promise<T> {
  if (!files.length) throw new Error('未选择 SVN 操作目标');
  const targets = files.map((file) => svnTarget(path.resolve(file)));
  // 路径包含换行或尾部空白时不能写入逐行清单，改用独立参数。
  if (targets.some((file) => /[\r\n]|\s$/.test(file))) return run(['--', ...targets]);
  return withSvnFile(targets.join('\n') + '\n', (file) => run(['--targets', file]));
}
