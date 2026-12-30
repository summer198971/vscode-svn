import {settings} from './extensionIdentity';
import {prepareDocuments} from './svnWorkspace';
import * as vscode from 'vscode';
import { SvnService } from './svnService';
import { SvnDiffProvider } from './diffProvider';
import { CommitLogStorage } from './commitLogStorage';
import { SvnFilterService } from './filterService';
import { escapeHtml, TemplateManager } from './templateManager';
import { ParsedStatusFile as FileStatus, statusLabel } from './svnStatusParser';
import * as path from 'path';
import { AiService } from './aiService';

export class SvnFolderCommitPanel {
    public static currentPanel: SvnFolderCommitPanel | undefined;
    private readonly _panel: vscode.WebviewPanel;
    private _disposables: vscode.Disposable[] = [];
    private _fileStatuses: FileStatus[] = [];
    private readonly aiService: AiService;
    private outputChannel: vscode.OutputChannel;
    private readonly filterService: SvnFilterService;
    private readonly templateManager: TemplateManager;
    private _filterStats: { totalFiles: number, filteredFiles: number, excludedFiles: number } = { totalFiles: 0, filteredFiles: 0, excludedFiles: 0 };

    private constructor(
        panel: vscode.WebviewPanel,
        private readonly extensionUri: vscode.Uri,
        private readonly folderPath: string,
        private readonly svnService: SvnService,
        private readonly diffProvider: SvnDiffProvider,
        private readonly logStorage: CommitLogStorage
    ) {
        this._panel = panel;
        this.aiService = new AiService();
        this.filterService = new SvnFilterService();
        this.templateManager = new TemplateManager(extensionUri);
        this.outputChannel = vscode.window.createOutputChannel('SVN 文件夹提交');
        
        this._update();

        this._panel.onDidDispose(() => this.dispose(), null, this._disposables);
        this._setupMessageHandlers();
    }

    public static async createOrShow(
        extensionUri: vscode.Uri,
        folderPath: string,
        svnService: SvnService,
        diffProvider: SvnDiffProvider,
        logStorage: CommitLogStorage
    ) {
        const column = vscode.window.activeTextEditor
            ? vscode.window.activeTextEditor.viewColumn
            : undefined;

        // 检查是否已存在面板
        if (SvnFolderCommitPanel.currentPanel) {
            // 比较文件夹路径，如果不同则关闭旧面板
            if (SvnFolderCommitPanel.currentPanel.folderPath !== folderPath) {
                console.log(`文件夹路径不同，关闭旧面板: ${SvnFolderCommitPanel.currentPanel.folderPath} -> ${folderPath}`);
                SvnFolderCommitPanel.currentPanel.dispose();
                // 注意：dispose() 方法会将 currentPanel 设置为 undefined
            } else {
                // 相同路径，直接显示现有面板
                SvnFolderCommitPanel.currentPanel._panel.reveal(column);
                return;
            }
        }

        const panel = vscode.window.createWebviewPanel(
            'svnFolderCommit',
            '提交文件夹到SVN',
            column || vscode.ViewColumn.One,
            {
                enableScripts: true,
                localResourceRoots: [extensionUri]
            }
        );

        SvnFolderCommitPanel.currentPanel = new SvnFolderCommitPanel(
            panel,
            extensionUri,
            folderPath,
            svnService,
            diffProvider,
            logStorage
        );
    }

    private async _update() {
        const webview = this._panel.webview;
        this._panel.title = `提交文件夹到SVN: ${path.basename(this.folderPath)}`;
        
        // 获取文件状态
        await this._updateFileStatuses();
        
        // 生成HTML
        webview.html = await this._getHtmlForWebview();
    }

    private _getFilterInfo(): { totalFiles: number, filteredFiles: number, excludedFiles: number } {
        return this._filterStats;
    }

    private async _updateFileStatuses() {
        try {
            const entries=await this.svnService.candidates(this.folderPath);
            const root=await this.svnService.workingCopyRoot(this.folderPath);
            const showMissing=settings().get('showMissingFiles',true);
            this._fileStatuses=entries.filter(e=>e.type==='conflict' || ((showMissing || e.type!=='missing') &&
                !this.filterService.shouldExcludeFile(e.path,root))).map(e=>({...e,status:statusLabel(e)}));
            this._filterStats={totalFiles:entries.length,filteredFiles:this._fileStatuses.length,excludedFiles:entries.length-this._fileStatuses.length};
        } catch(error) {
            this._fileStatuses=[];
            vscode.window.showErrorMessage('读取变更清单失败 '+error);
        }
    }

    /**
     * 将选中的文件加入 changelist（issue #21）
     * 未版本控制的文件不能加入 changelist，会被自动过滤并提示
     */
    private async _setChangelist(filePaths: string[], name: string): Promise<void> {
        try {
            if (filePaths.length === 0) {
                vscode.window.showInformationMessage('请先勾选要操作的文件');
                return;
            }
            if (!name) {
                vscode.window.showInformationMessage('请输入 changelist 名称');
                return;
            }

            // 未版本控制的文件不能加入 changelist
            const eligible = filePaths.filter(p => {
                const st = this._fileStatuses.find(f => f.path === p);
                return st && st.type !== 'unversioned';
            });
            const skipped = filePaths.length - eligible.length;
            if (eligible.length === 0) {
                vscode.window.showWarningMessage('未版本控制的文件不能加入 changelist，请先将其添加到版本控制（svn add）');
                return;
            }

            await this.svnService.setChangelist(eligible, name);
            if (skipped > 0) {
                vscode.window.showInformationMessage(`已将 ${eligible.length} 个文件加入 changelist「${name}」（${skipped} 个未版本控制的文件已跳过）`);
            } else {
                vscode.window.showInformationMessage(`已将 ${eligible.length} 个文件加入 changelist「${name}」`);
            }
            await this._update();
        } catch (error: any) {
            vscode.window.showErrorMessage(`加入 changelist 失败: ${error.message}`);
        }
    }

    /**
     * 将选中的文件移出 changelist（issue #21）
     */
    private async _removeFromChangelist(filePaths: string[]): Promise<void> {
        try {
            if (filePaths.length === 0) {
                vscode.window.showInformationMessage('请先勾选要操作的文件');
                return;
            }

            await this.svnService.removeFromChangelist(filePaths);
            vscode.window.showInformationMessage(`已将 ${filePaths.length} 个文件移出 changelist`);
            await this._update();
        } catch (error: any) {
            vscode.window.showErrorMessage(`移出 changelist 失败: ${error.message}`);
        }
    }

    private async _showFileDiff(filePath: string) {
        // 创建新的webview面板显示文件差异
        const diffPanel = vscode.window.createWebviewPanel(
            'svnFileDiff',
            `文件差异: ${path.basename(filePath)}`,
            vscode.ViewColumn.Beside,
            { enableScripts: true }
        );

        const diff = await this.diffProvider.getDiff(filePath).catch(error=>'无法读取差异 '+error);
        diffPanel.webview.html = this._getHtmlForDiffView(filePath, diff);
    }

    private submitting=false;
    private async _commitFiles(files:string[],message:string) {
        if(this.submitting) return;
        this.submitting=true;
        try {
            const result=await this.svnService.commitFiles(files,message,this.folderPath,this._fileStatuses);
            if(result.status==='committed') {
                this.logStorage.addLog(message,this.folderPath);
                vscode.window.showInformationMessage('已提交到 r'+result.revision);
                this._panel.dispose();
                return;
            }
            const label={conflict:'请先解决冲突',skipped:'已跳过提交',updated:'仅更新，未提交',cancelled:'已取消提交',unchanged:'没有变更'}[result.status];
            vscode.window.showInformationMessage(label);
            await this._update();
        } catch(error) {
            vscode.window.showErrorMessage('提交失败 '+error);
            await this._update();
        } finally {this.submitting=false;}
    }

    private async _generateAICommitLog(files:string[]):Promise<string> {
        const selected=new Set(files);
        const entries=this._fileStatuses.filter(e=>selected.has(e.path));
        if(!entries.length || entries.length!==selected.size) throw new Error('请先选择有效的文件');
        if(!await prepareDocuments(files,false)) return '';
        const diffs=await this.diffProvider.collectDiffs(entries,this.folderPath);
        return this.aiService.generateCommitMessage(diffs.join('\n\n'));
    }

    private _setupMessageHandlers() {
        // 添加一个标志，表示 AI 生成是否正在进行中
        let isGeneratingAILog = false;

        this._panel.webview.onDidReceiveMessage(
            async (message) => {
                const paths:string[]=message.files || (message.file ? [message.file]:[]);
                const known=new Set(this._fileStatuses.map(f=>f.path));
                if(paths.some(p=>!known.has(p))) {vscode.window.showWarningMessage('变更清单已过期，请重新选择');return;}
                switch (message.command) {
                    case 'commit':
                        await this._commitFiles(message.files, message.message);
                        return;
                    case 'showError':
                        // webview 前端校验的错误提示（此前该消息无人处理，提示被静默丢弃）
                        vscode.window.showErrorMessage(message.text || '未知错误');
                        return;
                    case 'showDiff':
                        await this._showFileDiff(message.file);
                        return;
                    case 'generateAILog':
                        // 如果已经在生成中，则不再重复调用
                        if (isGeneratingAILog) {
                            this.outputChannel.appendLine(`[generateAILog] 已有 AI 生成任务正在进行中，忽略此次请求`);
                            return;
                        }

                        try {
                            isGeneratingAILog = true;
                            this._panel.webview.postMessage({ command: 'setGeneratingStatus', status: true });
                            
                            // 生成 AI 日志
                            const aiLog = await this._generateAICommitLog(message.files);
                            
                            // 应用前缀
                            if (aiLog) {
                                const messageWithPrefix = message.prefix ? message.prefix+'\n'+aiLog : aiLog;
                                this._panel.webview.postMessage({ 
                                    command: 'setCommitMessage', 
                                    message: messageWithPrefix, draft:message.draft, prefix:message.prefix
                                });
                            }
                        } catch (error: any) {
                            vscode.window.showErrorMessage(`生成 AI 提交日志失败: ${error.message}`);
                        } finally {
                            isGeneratingAILog = false;
                            this._panel.webview.postMessage({ command: 'setGeneratingStatus', status: false });
                        }
                        return;
                    case 'savePrefix':
                        // 保存前缀到历史记录
                        this.logStorage.addPrefix(message.prefix);
                        return;
                    case 'selectedFiles':
                        // 处理选中的文件列表
                        return;
                    case 'showSideBySideDiff':
                        // 查找文件状态
                        const fileStatus = this._fileStatuses.find(f => f.path === message.file);
                        if (fileStatus && fileStatus.type === 'modified') {
                            // 如果是修改状态，显示左右对比
                            await this.diffProvider.showDiff(message.file);
                        } else {
                            // 其他状态，直接打开文件
                            const uri = vscode.Uri.file(message.file);
                            try {
                                await vscode.commands.executeCommand('vscode.open', uri);
                            } catch (error: any) {
                                vscode.window.showErrorMessage(`打开文件失败: ${error.message}`);
                            }
                        }
                        return;
                    case 'revertFile':
                        await this._revertFile(message.file);
                        return;
                    case 'revertFiles':
                        await this._revertFiles(message.files || []);
                        return;
                    case 'deleteFile':
                        await this._deleteFile(message.file);
                        return;
                    case 'deleteFiles':
                        await this._deleteFiles(message.files || []);
                        return;
                    case 'setChangelist':
                        await this._setChangelist(message.files || [], String(message.name || '').trim());
                        return;
                    case 'removeChangelist':
                        await this._removeFromChangelist(message.files || []);
                        return;
                }
            },
            null,
            this._disposables
        );
    }

    private async _getHtmlForWebview(): Promise<string> {
        try {
            // 准备模板变量
            const templateVariables = {
                FILTER_INFO: this._renderFilterInfo(),
                FILE_LIST: this._renderFileList(this._fileStatuses),
                PREFIX_OPTIONS: this._renderPrefixOptions(),
                LATEST_PREFIX: escapeHtml(this.logStorage.getLatestPrefix()),
                CHANGELIST_OPTIONS: this._renderChangelistOptions(),
                ALLOW_EMPTY_COMMIT_MESSAGE: settings().get<boolean>('allowEmptyCommitMessage', false) ? 'true' : 'false'
            };

            // 使用内联模板（CSS 和 JS 内嵌在 HTML 中）
            return await this.templateManager.loadInlineTemplate('folderCommitPanel', templateVariables);
        } catch (error) {
            console.error('加载模板失败，使用备用模板:', error);
            // 如果模板加载失败，返回一个简单的备用模板
            return this._getFallbackHtml();
        }
    }

    private _getFallbackHtml(): string {
        return `
            <!DOCTYPE html>
            <html>
            <head>
                <meta charset="UTF-8">
                <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
                <style>
                    body { padding: 20px; font-family: var(--vscode-font-family); }
                    .error { color: var(--vscode-errorForeground); }
                </style>
            </head>
            <body>
                <div class="error">
                    <h2>模板加载失败</h2>
                    <p>无法加载文件夹提交面板模板，请检查模板文件是否存在。</p>
                </div>
            </body>
            </html>
        `;
    }

    private _renderFilterInfo(): string {
        const filterInfo = this._getFilterInfo();
        const hasExcluded = filterInfo.excludedFiles > 0;
        const cssClass = hasExcluded ? 'filter-info has-excluded' : 'filter-info';
        
        if (filterInfo.totalFiles === 0) {
            return `<div class="${cssClass}">📁 没有检测到文件变更</div>`;
        }
        
        if (hasExcluded) {
            return `<div class="${cssClass}">
                🔍 文件统计: 总共 ${filterInfo.totalFiles} 个文件，显示 ${filterInfo.filteredFiles} 个，
                <strong>排除了 ${filterInfo.excludedFiles} 个文件</strong>
                <br>💡 被排除的文件不会显示在列表中，也不会被提交到SVN
            </div>`;
        } else {
            return `<div class="${cssClass}">📊 显示 ${filterInfo.filteredFiles} 个文件</div>`;
        }
    }

    private _renderFileList(files: FileStatus[]): string {
        return files.map(file => {
            const escapedPath=escapeHtml(file.path);
            const escapedFileName=escapeHtml(path.basename(file.displayName))+(file.directory?'/':'');
            const escapedFilePath=escapeHtml(path.dirname(file.displayName));
            const escapedChangelist=escapeHtml(file.changelist || '');
            const blocked=['conflict','obstructed','unknown'].includes(file.type);

            // 根据状态设置不同的样式类
            let statusClass = file.type;
            if (file.status.includes('冲突')) {
                statusClass = 'conflict';
            } else if (file.status.includes('丢失')) {
                statusClass = 'missing';
            }

            // 确定是否显示恢复按钮（只在文件是已修改、已删除或丢失状态时显示）
            const showRevertButton = file.type === 'modified' || file.type === 'deleted' || file.type === 'missing';
            // 确定是否显示删除按钮（已计划删除的文件无需再删除）
            const showDeleteButton = !blocked && file.type !== 'deleted' && !file.directory;

            return `
                <div class="file-item status-${statusClass}" 
                     data-path="${escapedPath}"
                     data-name="${escapeHtml(file.displayName)}"
                     data-type="${file.type}"
                     ${file.changelist ? `data-changelist="${escapedChangelist}"` : ''}>
                    <span class="checkbox-cell">
                        <input type="checkbox" class="file-checkbox" ${blocked?'disabled':''}>
                    </span>
                    <span class="file-name" title="${escapedFileName}">${escapedFileName}</span>
                    <span class="file-path" title="${escapedFilePath}">${escapedFilePath}</span>
                    <span class="file-status" title="${file.status}${file.changelist ? ' | changelist: ' + escapedChangelist : ''}">${file.status}${file.changelist ? `<span class="changelist-badge" title="changelist: ${escapedChangelist}">🏷${escapedChangelist}</span>` : ''}</span>
                    <span class="file-action">
                        ${file.type !== 'deleted' && file.type !== 'missing' ? `
                            <button class="diff-button" title="查看内联差异">差异</button>
                            <button class="side-by-side-button" title="${file.type === 'modified' ? '查看左右对比' : '打开文件'}">${file.type === 'modified' ? '对比' : '打开'}</button>
                        ` : ''}
                        ${showRevertButton ? `
                            <button class="revert-button" title="恢复文件修改">恢复</button>
                        ` : ''}
                        ${showDeleteButton ? `
                            <button class="delete-button" title="${file.type === 'unversioned' ? '删除本地文件' : '从版本控制中删除文件'}">删除</button>
                        ` : ''}
                    </span>
                </div>
            `;
        }).join('');
    }

    private _renderPrefixOptions(): string {
        const prefixes = this.logStorage.getPrefixes();
        return prefixes.map(prefix =>
            `<option value="${escapeHtml(prefix)}">${escapeHtml(prefix)}</option>`
        ).join('');
    }

    /**
     * 渲染 changelist 筛选下拉选项（issue #21）
     * 值使用特殊标记：空=全部，__ungrouped__=未分组，其余为 changelist 名称
     */
    private _renderChangelistOptions(): string {
        const names = [...new Set(
            this._fileStatuses.map(f => f.changelist).filter((c): c is string => !!c)
        )].sort((a, b) => a.localeCompare(b));

        let html = '<option value="">全部文件</option>';
        if (names.length > 0) {
            html += `<option value="__ungrouped__">未分组 (${this._fileStatuses.filter(f => !f.changelist).length})</option>`;
            html += names.map(name => {
                const count = this._fileStatuses.filter(f => f.changelist === name).length;
                const escaped = escapeHtml(name);
                return `<option value="${escaped}">${escaped} (${count})</option>`;
            }).join('');
        }
        return html;
    }

    private _getHtmlForDiffView(filePath: string, diff: string): string {
        return `
            <!DOCTYPE html>
            <html>
            <head>
                <meta charset="UTF-8">
                <style>
                    .diff-content {
                        font-family: monospace;
                        white-space: pre;
                        padding: 10px;
                    }
                    .diff-added { background-color: var(--vscode-diffEditor-insertedTextBackground); }
                    .diff-removed { background-color: var(--vscode-diffEditor-removedTextBackground); }
                </style>
            </head>
            <body>
                <h2>文件差异: ${path.basename(filePath)}</h2>
                <div class="diff-content">${this._formatDiff(diff)}</div>
            </body>
            </html>
        `;
    }

    private _formatDiff(diff: string): string {
        return diff
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .split('\n')
            .map(line => {
                if (line.startsWith('+')) {
                    return `<div class="diff-added">${line}</div>`;
                } else if (line.startsWith('-')) {
                    return `<div class="diff-removed">${line}</div>`;
                }
                return `<div>${line}</div>`;
            })
            .join('');
    }

    private async _revertFile(filePath: string): Promise<void> {
        await this._revertFiles([filePath]);
    }

    /**
     * 批量恢复文件（丢弃本地修改）
     */
    private async _revertFiles(filePaths: string[]): Promise<void> {
        try {
            if (filePaths.length === 0) {
                return;
            }
            const detail = filePaths.length <= 3
                ? filePaths.map(f => path.basename(f)).join('、')
                : `${path.basename(filePaths[0])} 等 ${filePaths.length} 个文件`;
            const result = await vscode.window.showWarningMessage(
                `确定要恢复「${detail}」的本地修改吗？此操作不可撤销。`,
                { modal: true },
                '确定恢复',
                '取消'
            );

            if (result === '确定恢复') {
                await this.svnService.revertFiles(filePaths);
                vscode.window.showInformationMessage(`已成功恢复 ${filePaths.length} 个文件`);
                // 刷新文件状态列表
                await this._update();
            }
        } catch (error: any) {
            vscode.window.showErrorMessage(`恢复文件失败: ${error.message}`);
        }
    }

    /**
     * 删除单个文件
     */
    private async _deleteFile(filePath: string): Promise<void> {
        await this._deleteFiles([filePath]);
    }

    /**
     * 批量删除文件
     * 版本控制中的文件执行 svn delete --force（同时删除本地文件）；
     * 未版本控制的文件直接移到系统回收站
     */
    private async _deleteFiles(filePaths: string[]): Promise<void> {
        try {
            if (filePaths.length === 0) {
                return;
            }

            for(const file of filePaths) {
                if((await vscode.workspace.fs.stat(vscode.Uri.file(file)).then(stat=>stat.type,()=>0)) & vscode.FileType.Directory) {
                    throw new Error('为避免删除未选中的子项，请逐项选择文件');
                }
            }
            // 分类：未版本控制的文件走本地删除，其余走 svn delete
            const unversionedFiles: string[] = [];
            const versionedFiles: string[] = [];
            filePaths.forEach(filePath => {
                const fileStatus = this._fileStatuses.find(f => f.path === filePath);
                if (fileStatus?.type === 'unversioned') {
                    unversionedFiles.push(filePath);
                } else {
                    versionedFiles.push(filePath);
                }
            });

            const detail = filePaths.length <= 3
                ? filePaths.map(f => path.basename(f)).join('、')
                : `${path.basename(filePaths[0])} 等 ${filePaths.length} 个文件`;
            const tips: string[] = [];
            if (versionedFiles.length > 0) {
                tips.push(`${versionedFiles.length} 个文件将从版本控制中删除（计划删除，提交后生效）`);
            }
            if (unversionedFiles.length > 0) {
                tips.push(`${unversionedFiles.length} 个未版本控制的文件将移到系统回收站`);
            }
            const result = await vscode.window.showWarningMessage(
                `确定要删除「${detail}」吗？\n${tips.join('；')}。`,
                { modal: true, detail: '删除操作会连同本地文件一起删除（未版本控制文件移入回收站）。' },
                '确定删除',
                '取消'
            );

            if (result !== '确定删除') {
                return;
            }

            if(!await prepareDocuments(filePaths,false)) return;
            if (versionedFiles.length > 0) {
                await this.svnService.removeFiles(versionedFiles);
            }
            if (unversionedFiles.length > 0) {
                for (const filePath of unversionedFiles) {
                    await vscode.workspace.fs.delete(vscode.Uri.file(filePath), { useTrash: true });
                }
            }

            vscode.window.showInformationMessage(`已成功删除 ${filePaths.length} 个文件`);
            // 刷新文件状态列表
            await this._update();
        } catch (error: any) {
            vscode.window.showErrorMessage(`删除文件失败: ${error.message}`);
        }
    }

    public dispose() {
        SvnFolderCommitPanel.currentPanel = undefined;
        this._panel.dispose();
        while (this._disposables.length) {
            const disposable = this._disposables.pop();
            if (disposable) {
                disposable.dispose();
            }
        }
    }
} 