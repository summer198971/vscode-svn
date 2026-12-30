import { settings, namespace } from './extensionIdentity';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { minimatch } from 'minimatch';
import { svnTarget } from './svnArgs';
import * as vscode from 'vscode';

/**
 * SVN认证信息接口
 */
export interface SvnCredential {
  username: string;
  password: string;
  serverUrl: string;
  lastUsed: Date;
  description?: string;
}

/**
 * SVN认证服务类
 * 负责管理多仓库的认证信息存储和检索
 */
export class SvnAuthService {
  private static readonly CREDENTIAL_KEY = namespace + '.credentials';
  private context: vscode.ExtensionContext;

  constructor(context: vscode.ExtensionContext) {
    this.context = context;
  }

  /**
   * 根据SVN项目URL获取认证信息
   * @param repoUrl SVN项目完整URL（如：http://svn.company.com/projects/projectA/trunk）
   * @returns 认证信息或undefined
   */
  public async getCredential(repoUrl: string): Promise<SvnCredential | undefined> {
    const config = settings();
    const timeout = config.get<number>('authenticationConfig.credentialTimeout', 86400) * 1000;
    const patterns = config.get<Record<string, string>>('authenticationConfig.serverPatterns', {});
    const credentials = await this.getAllCredentials();
    const valid = (key: string) =>
      credentials[key] && (!timeout || Date.now() - credentials[key].lastUsed.getTime() < timeout);
    const match = (key: string) => ({ ...credentials[key], serverUrl: key });
    if (valid(repoUrl)) return match(repoUrl);
    for (const [pattern, key] of Object.entries(patterns).sort((a, b) => b[0].length - a[0].length)) {
      if (valid(key) && minimatch(repoUrl, pattern, { dot: true, nonegate: true, nocomment: true }))
        return match(key);
    }
    const key = Object.keys(credentials)
      .filter((key) => valid(key) && this.isUrlMatch(repoUrl, key))
      .sort((a, b) => new URL(b).pathname.length - new URL(a).pathname.length)[0];
    return key ? match(key) : undefined;
  }

  /**
   * 保存认证信息
   * @param repoUrl SVN项目完整URL（如：http://svn.company.com/projects/projectA/trunk）
   * @param username 用户名
   * @param password 密码
   * @param description 描述（可选）
   */
  public async saveCredential(
    repoUrl: string,
    username: string,
    password: string,
    description?: string
  ): Promise<void> {
    try {
      const credentials = await this.getAllCredentials();

      credentials[repoUrl] = {
        username,
        password,
        serverUrl: repoUrl,
        lastUsed: new Date(),
        description
      };

      await this.context.secrets.store(SvnAuthService.CREDENTIAL_KEY, JSON.stringify(credentials));

      console.log(`已保存仓库 ${repoUrl} 的认证信息`);
    } catch (error: any) {
      console.error('保存认证信息失败:', error);
      throw new Error(`保存认证信息失败: ${error.message}`);
    }
  }

  /**
   * 删除特定仓库的认证信息
   * @param repoUrl 仓库根URL
   */
  public async removeCredential(repoUrl: string): Promise<void> {
    try {
      const credentials = await this.getAllCredentials();

      if (credentials[repoUrl]) {
        delete credentials[repoUrl];
        await this.context.secrets.store(SvnAuthService.CREDENTIAL_KEY, JSON.stringify(credentials));
        console.log(`已删除仓库 ${repoUrl} 的认证信息`);
      }
    } catch (error: any) {
      console.error('删除认证信息失败:', error);
      throw new Error(`删除认证信息失败: ${error.message}`);
    }
  }

  /**
   * 清除所有认证信息
   */
  public async clearAllCredentials(): Promise<void> {
    try {
      await this.context.secrets.delete(SvnAuthService.CREDENTIAL_KEY);
      console.log('已清除所有SVN认证信息');
    } catch (error: any) {
      console.error('清除认证信息失败:', error);
      throw new Error(`清除认证信息失败: ${error.message}`);
    }
  }

  /**
   * 获取所有认证信息
   * @returns 所有认证信息的映射
   */
  public async getAllCredentials(): Promise<Record<string, SvnCredential>> {
    try {
      const credentialsJson = await this.context.secrets.get(SvnAuthService.CREDENTIAL_KEY);

      if (!credentialsJson) {
        return {};
      }

      const credentials = JSON.parse(credentialsJson);

      // 恢复Date对象
      for (const credential of Object.values(credentials) as SvnCredential[]) {
        credential.lastUsed = new Date(credential.lastUsed);
      }

      return credentials;
    } catch (error) {
      console.error('获取认证信息失败:', error);
      return {};
    }
  }

  /**
   * 获取当前工作副本的完整SVN URL（用于认证管理）
   * @param workingPath SVN工作副本路径
   * @returns 完整的SVN URL或null
   */
  public async getRepositoryRootUrl(workingPath: string): Promise<string | null> {
    try {
      const result = await promisify(execFile)('svn', ['info', '--show-item', 'url', '.'], {
        cwd: workingPath,
        timeout: 10000
      });
      return result.stdout.trim() || null;
    } catch {
      return null;
    }
  }

  /** 缺省仅向下继承，禁止相似目录名和子项目反向匹配。 */
  private isUrlMatch(targetUrl: string, storedUrl: string) {
    try {
      const target = new URL(targetUrl),
        stored = new URL(storedUrl);
      const base = stored.pathname.replace(/\/+$/, '');
      return (
        target.protocol === stored.protocol &&
        target.host === stored.host &&
        (target.pathname === base || target.pathname.startsWith(base + '/'))
      );
    } catch {
      return false;
    }
  }

  /**
   * 更新认证信息的最后使用时间
   * @param repoUrl 仓库根URL
   */
  public async updateLastUsed(repoUrl: string): Promise<void> {
    try {
      const credentials = await this.getAllCredentials();

      if (credentials[repoUrl]) {
        credentials[repoUrl].lastUsed = new Date();
        await this.context.secrets.store(SvnAuthService.CREDENTIAL_KEY, JSON.stringify(credentials));
      }
    } catch (error) {
      console.error('更新最后使用时间失败:', error);
    }
  }

  /**
   * 验证认证信息是否有效
   * @param repoUrl 仓库URL
   * @param username 用户名
   * @param password 密码
   * @returns 验证结果
   */
  public async validateCredential(
    repoUrl: string,
    username: string,
    password: string
  ): Promise<{ valid: boolean; error?: string }> {
    try {
      await promisify(execFile)(
        'svn',
        [
          'info',
          '--username',
          username,
          '--password',
          password,
          '--non-interactive',
          '--no-auth-cache',
          '--trust-server-cert',
          '--',
          svnTarget(repoUrl)
        ],
        { timeout: 10000 }
      );
      return { valid: true };
    } catch (error: any) {
      let errorMessage = '认证验证失败';

      if (error.message.includes('E170001') || error.message.includes('Authentication failed')) {
        errorMessage = '用户名或密码错误';
      } else if (error.message.includes('E170013') || error.message.includes('Unable to connect')) {
        errorMessage = '无法连接到SVN服务器';
      } else if (error.message.includes('timeout')) {
        errorMessage = '连接超时';
      }

      return { valid: false, error: errorMessage };
    }
  }

  /**
   * 获取配置的自动保存设置
   * @returns 是否自动保存认证信息
   */
  public getAutoSaveCredentials(): boolean {
    const config = settings();
    return config.get('authenticationConfig.autoSaveCredentials', true);
  }

  /**
   * 获取配置的自动提示设置
   * @returns 认证失败时是否自动提示
   */
  public getDefaultAuthPrompt(): boolean {
    const config = settings();
    return config.get('authenticationConfig.defaultAuthPrompt', true);
  }
}
