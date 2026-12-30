import { namespace, settings } from './extensionIdentity';
import { existsSync } from 'fs';
import type { SvnService } from './svnService';
import { validateIgnorePath } from './svnIgnore';
import { inside } from './svnArgs';
import * as vscode from 'vscode';
import * as path from 'path';
import { minimatch } from 'minimatch';

/**
 * SVN过滤服务类
 * 用于过滤不需要进行SVN操作的文件和文件夹
 */
export class SvnFilterService {
  private readonly localKey = namespace + '.localIgnoredPaths';
  private localPaths: Set<string>;
  private pending: Promise<unknown> = Promise.resolve();

  constructor(private readonly storage?: vscode.Memento, private readonly svn?: SvnService) {
    this.localPaths = new Set(storage?.get<string[]>(this.localKey, []));
  }

  private localPath(file: string) {
    const absolute = path.resolve(file);
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
  }

  /** 目录规则按完整路径向上查找，不能跨入独立工作副本。 */
  isLocallyIgnored(file: string, root?: string): boolean {
    if (!this.localPaths.size) return false;
    const target = this.localPath(file);
    const boundary = root && this.localPath(root);
    let current = target;
    while (!this.localPaths.has(current)) {
      const parent = path.dirname(current);
      if (parent === current || current === boundary) return false;
      current = parent;
    }
    return !!boundary || !this.crossesWorkingCopy(current, target);
  }

  private crossesWorkingCopy(parent: string, file: string): boolean {
    for (let child = file; path.relative(child, parent); child = path.dirname(child)) {
      if (existsSync(path.join(child, '.svn'))) return true;
    }
    return false;
  }

  hasLocalIgnoreBelow(directory: string): boolean {
    for (const file of this.localPaths) {
      if (inside(directory, file) && !this.crossesWorkingCopy(directory, file)) return true;
    }
    return false;
  }

  async setLocalIgnore(file: string, ignored: boolean): Promise<boolean> {
    const storage = this.storage;
    if (!storage) throw new Error('无法访问插件本地存储');
    const target = this.localPath(file);
    validateIgnorePath(target);
    // 不同工作副本共用一份本机设置，持久化成功后再发布新的规则集合。
    const persist = async () => {
      if (this.localPaths.has(target) === ignored) return false;
      const updated = new Set(this.localPaths);
      if (ignored) updated.add(target);
      else updated.delete(target);
      await storage.update(this.localKey, Array.from(updated));
      this.localPaths = updated;
      return true;
    };
    const change = () => this.svn ? this.svn.write(file, persist) : persist();
    const current = this.pending.then(change, change);
    this.pending = current;
    return current;
  }

  /**
   * 检查文件是否应该被排除
   * @param filePath 文件路径
   * @param basePath 基础路径（用于计算相对路径）
   * @returns 是否应该被排除
   */
  public shouldExcludeFile(filePath: string, basePath?: string): boolean {
    if (this.isLocallyIgnored(filePath, basePath)) return true;
    const config = settings();
    const excludeFiles = config.get<string[]>('excludeFiles', []);
    const excludeFolders = config.get<string[]>('excludeFolders', []);
    
    // 获取文件名和相对路径
    const fileName = path.basename(filePath);
    const relativePath = basePath ? path.relative(basePath, filePath) : filePath;
    
    // 检查文件名是否匹配排除模式
    for (const pattern of excludeFiles) {
      if (this.matchPattern(fileName, pattern) || this.matchPattern(relativePath, pattern)) {
        return true;
      }
    }
    
    // 检查路径中是否包含被排除的文件夹
    const pathParts = relativePath.split(path.sep);
    if (pathParts.includes('.svn-logs') || pathParts.includes('.svn')) return true;
    for (const part of pathParts) {
      if (excludeFolders.includes(part)) {
        return true;
      }
    }
    
    return false;
  }
  
  /**
   * 检查文件夹是否应该被排除
   * @param folderPath 文件夹路径
   * @param basePath 基础路径（用于计算相对路径）
   * @returns 是否应该被排除
   */
  public shouldExcludeFolder(folderPath: string, basePath?: string): boolean {
    if (this.isLocallyIgnored(folderPath, basePath)) return true;
    const config = settings();
    const excludeFolders = config.get<string[]>('excludeFolders', []);
    
    // 获取文件夹名和相对路径
    const folderName = path.basename(folderPath);
    const relativePath = basePath ? path.relative(basePath, folderPath) : folderPath;
    
    // 检查文件夹名是否在排除列表中
    if (excludeFolders.includes(folderName)) {
      return true;
    }
    
    // 检查相对路径中是否包含被排除的文件夹
    const pathParts = relativePath.split(path.sep);
    if (pathParts.includes('.svn-logs') || pathParts.includes('.svn')) return true;
    for (const part of pathParts) {
      if (excludeFolders.includes(part)) {
        return true;
      }
    }
    
    return false;
  }
  
  /**
   * 过滤文件列表
   * @param files 文件路径列表
   * @param basePath 基础路径
   * @returns 过滤后的文件列表
   */
  public filterFiles(files: string[], basePath?: string): string[] {
    return files.filter(file => !this.shouldExcludeFile(file, basePath));
  }
  
  /**
   * 过滤文件夹列表
   * @param folders 文件夹路径列表
   * @param basePath 基础路径
   * @returns 过滤后的文件夹列表
   */
  public filterFolders(folders: string[], basePath?: string): string[] {
    return folders.filter(folder => !this.shouldExcludeFolder(folder, basePath));
  }
  
  /**
   * 使用glob模式匹配
   * @param text 要匹配的文本
   * @param pattern 匹配模式
   * @returns 是否匹配
   */
  private matchPattern(text: string, pattern: string): boolean {
    try {
      // 使用minimatch进行glob模式匹配
      return minimatch(text.split(path.sep).join('/'), pattern.split(path.sep).join('/'), {
        matchBase: true,  // 允许基础名称匹配
        dot: true,        // 匹配以.开头的文件
        nocase: process.platform === 'win32'  // Windows下忽略大小写
      });
    } catch (error) {
      // 如果模式无效，则进行简单的字符串匹配
      return text.includes(pattern);
    }
  }
  
  /**
   * 获取当前的排除配置
   * @returns 排除配置对象
   */
  public getExcludeConfig(): { files: string[], folders: string[] } {
    const config = settings();
    return {
      files: config.get<string[]>('excludeFiles', []),
      folders: config.get<string[]>('excludeFolders', [])
    };
  }
  
  /**
   * 更新排除配置
   * @param files 排除的文件模式列表
   * @param folders 排除的文件夹列表
   */
  public async updateExcludeConfig(files: string[], folders: string[]): Promise<void> {
    const config = settings();
    await config.update('excludeFiles', files, vscode.ConfigurationTarget.Workspace);
    await config.update('excludeFolders', folders, vscode.ConfigurationTarget.Workspace);
  }
  
  /**
   * 显示排除配置信息
   */
  public showExcludeInfo(): void {
    const config = this.getExcludeConfig();
    const message = `当前排除配置：\n\n文件模式：\n${config.files.join('\n')}\n\n文件夹：\n${config.folders.join('\n')}`;
    const local = Array.from(this.localPaths).join('\n') || '无';
    vscode.window.showInformationMessage(message + '\n\n仅本地忽略：\n' + local, { modal: true });
  }
} 