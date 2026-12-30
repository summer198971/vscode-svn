import { settings } from './extensionIdentity';
import * as vscode from 'vscode';
import { execFile } from 'child_process';
import { SvnAuthService } from './svnAuthService';
import { SvnAuthDialog } from './svnAuthDialog';

export function svnEnvironment(): NodeJS.ProcessEnv {
  const utf8 = settings().get('forceUtf8Output', true);
  const locale = process.platform === 'linux' ? 'C.UTF-8' : 'en_US.UTF-8';
  return { ...process.env, ...(utf8 ? { LANG: locale, LC_ALL: locale, LANGUAGE: 'en' } : {}) };
}

/** 文件内容始终保留原始字节，禁止让命令解释器再次解析路径。 */
export class SvnRunner {
  constructor(
    private readonly log: vscode.OutputChannel,
    private readonly auth?: SvnAuthService
  ) {}

  record(command: string, cwd: string, start: number, result: string) {
    this.log.appendLine('svn ' + command + ' · ' + cwd + ' · ' + (Date.now() - start) + ' 毫秒 · ' + result);
  }

  async savedCredential(url: string) {
    return this.auth?.getCredential(url);
  }
  async markUsed(key: string) {
    await this.auth?.updateLastUsed(key).catch(() => this.log.appendLine('更新凭据使用时间失败'));
  }

  private run(
    args: string[],
    cwd: string,
    signal?: AbortSignal,
    credential?: { username: string; password: string }
  ): Promise<Buffer> {
    const start = Date.now();
    const options = ['--non-interactive'];
    if (credential)
      options.push(
        '--username',
        credential.username,
        '--password',
        credential.password,
        '--no-auth-cache',
        '--trust-server-cert'
      );
    return new Promise((resolve, reject) => {
      execFile(
        'svn',
        [...options, ...args],
        { signal, cwd, env: svnEnvironment(), windowsHide: true, maxBuffer: 50 * 1024 * 1024, encoding: 'buffer' },
        (error, stdout, stderr) => {
          this.record(args[0], cwd, start, error ? '失败' : stdout.length + ' 字节');
          if (error) {
            const detail = stderr.toString('utf8').trim() || '执行失败，错误码 ' + error.code;
            reject(new Error('SVN ' + args[0] + ' 失败，' + detail));
          } else {
            if (stderr.length) this.log.appendLine(stderr.toString('utf8'));
            resolve(stdout);
          }
        }
      );
    });
  }

  async execute(args: string[], cwd: string, signal?: AbortSignal): Promise<Buffer> {
    const authFailed = (error: unknown) =>
      /E170001|E215004|authentication failed|认证失败|用户名或密码/i.test(String(error));
    try {
      return await this.run(args, cwd, signal);
    } catch (error) {
      if (!this.auth || !authFailed(error)) throw error;
      const explicit = args.find((arg) => /^(https?|svn(\+ssh)?|file):\/\//i.test(arg));
      const url = explicit?.replace(/@\d*$/, '') || (await this.auth.getRepositoryRootUrl(cwd));
      const saved = url ? await this.auth.getCredential(url) : undefined;
      if (saved) {
        try {
          const result = await this.run(args, cwd, signal, saved);
          await this.markUsed(saved.serverUrl);
          return result;
        } catch (retryError) {
          if (!authFailed(retryError)) throw retryError;
          await this.auth.removeCredential(saved.serverUrl);
        }
      }
      if (!this.auth.getDefaultAuthPrompt()) throw error;
      const input = await SvnAuthDialog.showAuthDialog(url || cwd, saved?.username);
      if (!input) throw new Error('用户取消了认证操作');
      const result = await this.run(args, cwd, signal, input);
      if (input.saveCredentials && url && this.auth.getAutoSaveCredentials()) {
        await this.auth
          .saveCredential(url, input.username, input.password)
          .catch(() => vscode.window.showWarningMessage('操作已执行，但保存认证信息失败'));
      }
      return result;
    }
  }
}
