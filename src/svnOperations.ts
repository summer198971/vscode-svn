import * as path from 'path';
import { promises as fs } from 'fs';
import { spawn } from 'child_process';
import { StringDecoder } from 'string_decoder';
import type { ConflictFile, SvnService } from './svnService';
import { svnTarget } from './svnArgs';
import { prepareDocuments, existingDirectory } from './svnWorkspace';
import { svnEnvironment, SvnRunner } from './svnRunner';

type Strategy = 'working' | 'mine' | 'theirs';
type Progress = (current: string, percent: number) => void;

/** 检出按实际进程退出状态反馈结果，省略全仓文件数量预扫描。 */
export class SvnOperations {
  constructor(
    private readonly svn: SvnService,
    private readonly runner: SvnRunner
  ) {}

  private async transfer(
    url: string,
    args: string[],
    cwd: string,
    user?: string,
    password?: string,
    progress?: (message: string) => void,
    signal?: AbortSignal
  ) {
    if (signal?.aborted) return { success: false, cancelled: true, message: '已取消' };
    const saved = user ? undefined : await this.runner.savedCredential(url);
    if (signal?.aborted) return { success: false, cancelled: true, message: '已取消' };
    if (saved) {
      user = saved.username;
      password = saved.password;
    }
    const start = Date.now();
    const options = ['--non-interactive'];
    if (user)
      options.push('--username', user, '--password', password || '', '--no-auth-cache', '--trust-server-cert');
    return new Promise<{ success: boolean; cancelled: boolean; message: string }>((resolve) => {
      const child = spawn('svn', [...options, ...args], { cwd, windowsHide: true, env: svnEnvironment() });
      let timer: NodeJS.Timeout | undefined;
      const timeout =
        args[0] === 'info'
          ? setTimeout(() => {
              child.kill('SIGKILL');
              detail = '连接超时';
            }, 15000)
          : undefined;
      let cancelled = false,
        detail = '',
        output = '',
        last = 0;
      const stop = () => {
        if (child.exitCode !== null || child.signalCode !== null || cancelled) return;
        cancelled = child.kill('SIGTERM');
        if (cancelled) timer = setTimeout(() => child.kill('SIGKILL'), 3000);
      };
      signal?.addEventListener('abort', stop, { once: true });
      const decoder = new StringDecoder('utf8');
      child.stdout.on('data', (chunk) => {
        output = (output + decoder.write(chunk)).slice(-4096);
        if (Date.now() - last > 100) {
          last = Date.now();
          progress?.(output.trim().split(/\r?\n/).pop() || '正在检出');
        }
      });
      child.stderr.setEncoding('utf8').on('data', (chunk) => {
        detail = (detail + chunk).slice(-8192);
      });
      child.on('error', (error) => {
        detail = error.message;
      });
      child.once('close', (code) => {
        clearTimeout(timeout);
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
        this.runner.record(args[0], cwd, start, code === 0 ? '完成' : cancelled ? '已取消' : '失败');
        if (code === 0 && saved) void this.runner.markUsed(saved.serverUrl);
        resolve({
          success: code === 0,
          cancelled: cancelled && code !== 0,
          message: code === 0 ? '操作完成' : detail || 'SVN 操作中断'
        });
      });
    });
  }
  testConnection(url: string, user?: string, password?: string, signal?: AbortSignal) {
    return this.transfer(
      url,
      ['info', '--xml', '--', svnTarget(url)],
      process.cwd(),
      user,
      password,
      undefined,
      signal
    );
  }
  async checkout(
    url: string,
    dest: string,
    user?: string,
    password?: string,
    progress?: (message: string, percent?: number) => void,
    signal?: AbortSignal
  ) {
    return this.transfer(
      url,
      ['checkout', '--', svnTarget(url), dest],
      await existingDirectory(path.dirname(dest)),
      user,
      password,
      progress,
      signal
    );
  }
  async scanConflicts(folder: string, progress?: Progress, signal?: AbortSignal): Promise<ConflictFile[]> {
    const list = await this.svn.status(folder, true, signal);
    return list
      .filter((e) => e.type === 'conflict')
      .map((e, index, all) => {
        progress?.(e.path, Math.round(((index + 1) * 100) / all.length));
        return {
          path: e.path,
          displayName: e.displayName,
          conflictType: e.treeConflicted ? 'tree' : e.props === 'conflicted' ? 'property' : 'text',
          status: e.status
        };
      });
  }
  async resolveConflict(file: string, strategy: Strategy) {
    return this.svn.write(file, async (root) => {
      const entry = (await this.svn.status(file)).find((e) => e.path === file && e.type === 'conflict');
      if (!entry) throw new Error('该节点已不在冲突列表中，请刷新');
      if (!(await prepareDocuments([file], true))) throw new Error('已取消操作');
      const mode = { working: 'working', mine: 'mine-full', theirs: 'theirs-full' }[strategy];
      if (!mode || (strategy !== 'working' && (entry.treeConflicted || entry.props === 'conflicted')))
        throw new Error('树或属性冲突请先手动处理，再标记已解决');
      if (strategy === 'working' && entry.item === 'conflicted') {
        const content = await fs.readFile(file);
        if (/^(?:<{7}|>{7}|\|{7}|={7})(?:\s|$)/m.test(content.toString('utf8').replace(/\0/g, '')))
          throw new Error('文件仍包含冲突标记，请保存合并结果');
      }
      await this.svn.executeSvnCommand(
        ['resolve', '--depth', 'empty', '--accept', mode, '--', svnTarget(file)],
        root
      );
      if ((await this.svn.status(file)).some((e) => e.path === file && e.type === 'conflict'))
        throw new Error('节点仍有未解决的冲突');
    });
  }
  async resolveConflicts(files: string[], strategy: Strategy, progress?: Progress, signal?: AbortSignal) {
    const failures: { file: string; error: string }[] = [];
    const items: { file: string; status: 'succeeded' | 'failed' | 'skipped' }[] = [];
    let succeeded = 0;
    for (const file of files) {
      if (signal?.aborted) {
        items.push({ file, status: 'skipped' });
        continue;
      }
      try {
        await this.resolveConflict(file, strategy);
        succeeded++;
        items.push({ file, status: 'succeeded' });
      } catch (error) {
        items.push({ file, status: 'failed' });
        failures.push({ file, error: String(error) });
      }
      progress?.(file, Math.round((100 * (succeeded + failures.length)) / files.length));
    }
    return { items, succeeded, failures, skipped: files.length - succeeded - failures.length };
  }
}
