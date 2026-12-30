import { createHash } from 'crypto';
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';

/**
 * 提交日志存储类
 */
export class CommitLogStorage {
  private context: vscode.ExtensionContext;
  private logs: Array<{
    timestamp: number;
    message: string;
    filePath: string;
  }>;
  private prefixes: string[] = [];
  private static readonly MAX_PREFIX_HISTORY = 10;

  constructor(
    context: vscode.ExtensionContext,
    private root: string,
    private uuid: string,
    private legacyFolder?: string
  ) {
    this.context = context;
    this.logs = this.loadLogs();
    this.prefixes = this.loadPrefixes();
  }
  private get directory() {
    const key = createHash('sha256')
      .update(JSON.stringify([this.uuid, this.root]))
      .digest('hex');
    return path.join(this.context.globalStorageUri?.fsPath || this.context.globalStoragePath, 'history', key);
  }
  private getStoragePath() {
    return path.join(this.directory, 'commit_logs.json');
  }
  private getPrefixStoragePath() {
    return path.join(this.directory, 'prefixes.json');
  }

  /**
   * 加载历史日志
   */
  private loadLogs(): Array<{ timestamp: number; message: string; filePath: string }> {
    try {
      let storagePath = this.getStoragePath();
      if (!fs.existsSync(storagePath)) {
        const folder = this.legacyFolder;
        storagePath =
          [this.root, folder]
            .filter(Boolean)
            .map((f) => path.join(f!, '.svn-logs', 'commit_logs.json'))
            .find((f) => fs.existsSync(f)) || storagePath;
      }
      if (fs.existsSync(storagePath)) {
        const data = fs.readFileSync(storagePath, 'utf8');
        return JSON.parse(data);
      }
    } catch (error) {
      console.error('加载提交日志失败:', error);
    }
    return [];
  }

  /**
   * 加载前缀历史
   */
  private loadPrefixes(): string[] {
    try {
      let prefixPath = this.getPrefixStoragePath();
      if (!fs.existsSync(prefixPath))
        prefixPath = path.join(
          this.context.globalStorageUri?.fsPath || this.context.globalStoragePath,
          'svn_prefix_history.json'
        );
      if (fs.existsSync(prefixPath)) {
        const data = fs.readFileSync(prefixPath, 'utf8');
        return JSON.parse(data);
      }
    } catch (error) {
      console.error('加载前缀历史失败:', error);
    }
    return [];
  }

  /**
   * 保存日志到本地
   */
  private saveLogs(): void {
    try {
      const storagePath = this.getStoragePath();
      // 确保目录存在
      const dir = path.dirname(storagePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(storagePath, JSON.stringify(this.logs, null, 2));
    } catch (error) {
      console.error('保存提交日志失败:', error);
    }
  }

  /**
   * 保存前缀历史
   */
  private savePrefixes(): void {
    try {
      const prefixPath = this.getPrefixStoragePath();
      // 确保目录存在
      const dir = path.dirname(prefixPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(prefixPath, JSON.stringify(this.prefixes, null, 2));
    } catch (error) {
      console.error('保存前缀历史失败:', error);
    }
  }

  /**
   * 添加新的提交日志
   */
  public addLog(message: string, filePath: string): void {
    this.logs = this.loadLogs();
    this.logs.unshift({
      timestamp: Date.now(),
      message,
      filePath
    });
    // 只保留最近的100条记录
    if (this.logs.length > 100) {
      this.logs = this.logs.slice(0, 100);
    }
    this.saveLogs();
  }

  /**
   * 添加前缀到历史记录
   */
  public addPrefix(prefix: string): void {
    // 如果前缀已存在，先移除它
    this.prefixes = this.loadPrefixes();
    const index = this.prefixes.indexOf(prefix);
    if (index !== -1) {
      this.prefixes.splice(index, 1);
    }

    // 添加到列表开头
    this.prefixes.unshift(prefix);

    // 限制数量
    if (this.prefixes.length > CommitLogStorage.MAX_PREFIX_HISTORY) {
      this.prefixes = this.prefixes.slice(0, CommitLogStorage.MAX_PREFIX_HISTORY);
    }

    this.savePrefixes();
  }

  /**
   * 获取历史日志
   * 每次获取前重新加载，确保数据最新
   */
  public getLogs(): Array<{ timestamp: number; message: string; filePath: string }> {
    // 重新加载日志，确保获取最新数据
    this.logs = this.loadLogs();
    return this.logs;
  }

  /**
   * 获取前缀历史
   */
  public getPrefixes(): string[] {
    // 重新加载前缀，确保获取最新数据
    this.prefixes = this.loadPrefixes();
    return this.prefixes;
  }

  /**
   * 获取最近使用的前缀
   */
  public getLatestPrefix(): string {
    const prefixes = this.getPrefixes();
    return prefixes.length > 0 ? prefixes[0] : '';
  }
}
