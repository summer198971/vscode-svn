(function() {
    const vscode = acquireVsCodeApi();
    const logList = document.getElementById('logList');
    const logDetails = document.getElementById('logDetails');
    const loading = document.getElementById('loading');
    const refreshButton = document.getElementById('refreshButton');
    const localRevisionInfo = document.getElementById('localRevisionInfo');
    const localRevisionNumber = document.getElementById('localRevisionNumber');
    
    // 筛选数量显示元素
    const logCountInfo = document.getElementById('logCountInfo');
    const logListHeader = document.getElementById('logListHeader');
    const logCountSummary = document.getElementById('logCountSummary');
    const logFilterStatus = document.getElementById('logFilterStatus');
    
    // 筛选表单元素
    const revisionFilter = document.getElementById('revisionFilter');
    const authorFilter = document.getElementById('authorFilter');
    const contentFilter = document.getElementById('contentFilter');
    const filterButton = document.getElementById('filterButton');
    const clearFilterButton = document.getElementById('clearFilterButton');
    const filterResult = document.getElementById('filterResult');
    
    // 日期筛选表单元素
    const dateFilterToggle = document.getElementById('dateFilterToggle');
    const revisionFilterSection = document.getElementById('revisionFilterSection');
    const dateFilterSection = document.getElementById('dateFilterSection');
    const startDateFilter = document.getElementById('startDateFilter');
    const endDateFilter = document.getElementById('endDateFilter');
    
    // 默认设置当前日期为结束日期，三天前为开始日期
    const localDay=d=>[d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
    const today = new Date();
    const threeDaysAgo = new Date(today);
    threeDaysAgo.setDate(today.getDate() - 2);
    
    // 格式化为 YYYY-MM-DD
    startDateFilter.value = localDay(threeDaysAgo);
    endDateFilter.value = localDay(today);
    
    // 日期筛选切换事件
    dateFilterToggle.addEventListener('change', () => {
        const useDate = dateFilterToggle.checked;
        revisionFilterSection.style.display = useDate ? 'none' : 'block';
        dateFilterSection.style.display = useDate ? 'block' : 'none';
    });
    
    // 存储目标路径信息
    let isDirectory = false;
    let targetSvnRelativePath = '';
    
    // 存储"只显示相关文件"选项的状态，默认为true（勾选）
    let showRelatedFilesOnly = true;
    
    let selectedRevision = null;
    let logEntries = [];
    
    let hasMore=false;
    function escapeHtml(value){return value.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
    function visibleCount(){return Array.from(document.querySelectorAll('.path-item')).filter(item=>item.style.display!=='none').length;}

    // 更新日志数量显示
    function updateLogCountDisplay(count, isFiltered, hasMoreLogs, filterDescription) {
        
        // 更新工具栏中的数量信息
        if (logCountInfo) {
            let countText = '';
            if (isFiltered) {
                countText = '(筛选结果: ' + count + ' 条)';
                if (hasMoreLogs) {
                    countText += ' 可加载更多';
                }
            } else {
                countText = '(显示: ' + count + ' 条)';
                if (hasMoreLogs) {
                    countText += ' 可加载更多';
                }
            }
            logCountInfo.textContent = countText;
            logCountInfo.style.color = isFiltered ? 'var(--vscode-notificationsWarningIcon-foreground)' : 'var(--vscode-descriptionForeground)';
        }
        
        // 更新日志列表头部信息
        if (logListHeader && logCountSummary && logFilterStatus) {
            if (count > 0) {
                logListHeader.style.display = 'block';
                
                // 设置数量摘要
                logCountSummary.textContent = '共 ' + count + ' 条日志记录';
                
                // 设置筛选状态
                if (isFiltered) {
                    let statusText = '🔍 筛选条件: ' + (filterDescription || '未知');
                    if (hasMoreLogs) {
                        statusText += ' (可加载更多历史记录)';
                    }
                    logFilterStatus.textContent = statusText;
                    logFilterStatus.style.color = 'var(--vscode-notificationsWarningIcon-foreground)';
                } else {
                    if (hasMoreLogs) {
                        logFilterStatus.textContent = '📄 显示最新记录 (可加载更多历史记录)';
                    } else {
                        logFilterStatus.textContent = '📄 显示全部记录';
                    }
                    logFilterStatus.style.color = 'var(--vscode-descriptionForeground)';
                }
            } else {
                logListHeader.style.display = 'none';
            }
        }
    }
    
    
    // 存储本地修订版本号
    let localRevision = null;
    
    // 初始化
    window.addEventListener('message', event => {
        const message = event.data;
        
        switch (message.command) {
            case 'setLoading':
                loading.style.display = message.value ? 'flex' : 'none';
                break;
            case 'remoteChanges': {
                const box=document.getElementById('remoteChanges');
                box.hidden=!message.paths.length;
                box.querySelector('summary').textContent='远端待更新 '+message.paths.length+' 项';
                box.querySelector('pre').textContent=message.paths.join('\n');
                break;
            }
            case 'updateLogList':
                hasMore=message.hasMoreLogs;
                logEntries = message.logEntries;
                
                // 更新isDirectory状态
                if (message.hasOwnProperty('isDirectory')) {
                    isDirectory = message.isDirectory;
                }
                
                // 更新SVN相对路径
                if (message.targetSvnRelativePath) {
                    targetSvnRelativePath = message.targetSvnRelativePath;
                }
                
                // 如果有选中的修订版本，使用它
                if (message.selectedRevision) {
                    selectedRevision = message.selectedRevision;
                } else if (logEntries.length > 0) {
                    // 否则，如果有日志条目，默认选择第一个
                    selectedRevision = logEntries[0].revision;
                    
                    // 自动触发选择第一个日志条目
                    vscode.postMessage({
                        command: 'selectRevision',
                        revision: selectedRevision
                    });
                }
                
                renderLogList(logEntries);
                break;
            case 'showRevisionDetails':

                
                // 更新isDirectory状态
                if (message.hasOwnProperty('isDirectory')) {
                    isDirectory = message.isDirectory;
                }
                
                // 更新SVN相对路径
                if (message.targetSvnRelativePath) {
                    targetSvnRelativePath = message.targetSvnRelativePath;
                }
                
                renderRevisionDetails(message.details);
                break;
            case 'filterResult':
                if (message.error) {
                    // 如果有错误信息，显示错误
                    filterResult.textContent = message.error;
                    filterResult.style.color = 'var(--vscode-errorForeground)';
                } else {
                    // 显示正常结果
                    filterResult.textContent = '找到 ' + message.count + ' 条记录';
                    filterResult.style.color = 'var(--vscode-descriptionForeground)';
                }
                break;
            case 'updateLocalRevision':
                localRevision = message.localRevision;
                
                // 更新界面显示
                if (localRevision) {
                    localRevisionNumber.textContent = 'r'+localRevision+'，最后修改 r'+message.changed;
                    localRevisionInfo.style.display = 'flex';
                } else {
                    localRevisionInfo.style.display = 'none';
                }
                break;
            case 'updateLogCount':
                updateLogCountDisplay(message.count, message.isFiltered, message.hasMoreLogs, message.filterDescription);
                break;
            case 'aiAnalysisComplete':
                // 恢复AI分析按钮状态
                const aiAnalysisButton = document.getElementById('aiAnalysisButton');
                if (aiAnalysisButton) {
                    aiAnalysisButton.disabled = !visibleCount();
                    aiAnalysisButton.textContent = '🤖 AI分析代码差异';
                }
                break;
        }
    });
    
    // 渲染日志列表
    function renderLogList(entries) {
        if (!entries || entries.length === 0) {
            logList.innerHTML = `
                <div class="empty-state">
                    <div class="empty-icon">📋</div>
                    <div>没有找到日志记录</div>
                </div>
            `;
            return;
        }
        
        let html = '';
        
        entries.forEach(entry => {
            const isSelected = entry.revision === selectedRevision;
            const messagePreview = entry.message.length > 100 
                ? entry.message.substring(0, 100) + '...' 
                : entry.message;
            
            html += `
                <div class="log-entry ${isSelected ? 'selected' : ''}" data-revision="${entry.revision}">
                    <div class="log-header">
                        <span class="log-revision">修订版本 ${entry.revision}</span>
                        <span class="log-author">${escapeHtml(entry.author)}</span>
                    </div>
                    <div class="log-date">${entry.date}</div>
                    <div class="log-message">${escapeHtml(messagePreview)}</div>
                </div>
            `;
        });
        
        if(hasMore) html += `
            <div class="load-more">
                <button id="loadMoreButton">加载更多</button>
            </div>
        `;
        
        logList.innerHTML = html;
        
        // 添加点击事件
        document.querySelectorAll('.log-entry').forEach(entry => {
            entry.addEventListener('click', () => {
                const revision = entry.getAttribute('data-revision');
                selectedRevision = revision;
                
                // 更新选中状态
                document.querySelectorAll('.log-entry').forEach(e => {
                    e.classList.remove('selected');
                });
                entry.classList.add('selected');
                
                // 发送消息到扩展
                vscode.postMessage({
                    command: 'selectRevision',
                    revision: revision
                });
            });
        });
        
        // 如果有选中的修订版本，滚动到选中的条目
        if (selectedRevision) {
            const selectedEntry = document.querySelector('.log-entry[data-revision="' + selectedRevision + '"]');
            if (selectedEntry) {
                selectedEntry.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
        }
        
        // 加载更多按钮
        const loadMoreButton = document.getElementById('loadMoreButton');
        if (loadMoreButton) {
            loadMoreButton.addEventListener('click', () => {
                vscode.postMessage({
                    command: 'loadMoreLogs',
                    limit: 50
                });
            });
        }
    }
    
    // 渲染修订版本详情
    function renderRevisionDetails(details) {
        if (!details) {
            logDetails.innerHTML = `
                <div class="empty-state">
                    <div class="empty-icon">📝</div>
                    <div>请选择一个日志条目查看详情</div>
                </div>
            `;
            return;
        }
        
        // 创建详情内容容器
        let html = `<div class="detail-content-container">`;
        
        // 添加详情头部
        html += `
            <div class="detail-header">
                <div class="detail-title">修订版本 ${details.revision}</div>
                <div class="detail-info">
                    <span>作者: ${escapeHtml(details.author)}</span>
                    <span>日期: ${details.date}</span>
                </div>
                <div class="detail-actions" style="margin-top: 10px;">
                    <button id="aiAnalysisButton" class="ai-analysis-button" data-revision="${details.revision}">
                        🤖 AI分析代码差异
                    </button>
                </div>
            </div>
            <div class="detail-message">${escapeHtml(details.message)}</div>
        `;
        
        // 添加文件列表
        if (details.paths && details.paths.length > 0) {
            
            html += `
                <div class="file-list-container">
                    <div class="file-list-header">
                        <div class="file-list-title-container">
                            <span class="file-list-title">变更文件列表</span>
                            <span class="file-count">共 ${details.paths.length} 个文件</span>
                        </div>
                        <div class="file-list-filter">
                            <label class="filter-label">
                                <input type="checkbox" id="showRelatedFilesOnly" class="filter-checkbox" checked="${showRelatedFilesOnly}" />
                                <span>只显示相关文件</span>
                            </label>
                        </div>
                    </div>
                    <div class="path-list-header">
                        <div class="path-action">操作</div>
                        <div class="path-filename">文件名</div>
                        <div class="path-filepath">相对路径</div>
                        <div class="path-detail">操作</div>
                    </div>
            `;
            
            details.paths.forEach((path, index) => {
                let actionLabel = '';
                switch (path.action) {
                    case 'A': actionLabel = '添加'; break;
                    case 'M': actionLabel = '修改'; break;
                    case 'D': actionLabel = '删除'; break;
                    case 'R': actionLabel = '替换'; break;
                    default: actionLabel = path.action;
                }
                
                // 获取文件名和相对路径
                const filePath = path.path;
                const fileName = filePath.split('/').pop();
                const relativePath = filePath;
                
                
                const base=targetSvnRelativePath.replace(/^\^/,'').replace(/\/$/,'') || '/';
                path.isRelated=relativePath===base || (isDirectory && (base==='/' || relativePath.startsWith(base+'/')));
                const fileNameHtml=escapeHtml(fileName);
                const relativePathHtml=path.isRelated?'<span class="highlight">'+escapeHtml(relativePath)+'</span>':escapeHtml(relativePath);
                const canViewDiff=path.kind!=='dir';

                html += `
                    <div class="path-item" data-related="${path.isRelated ? 'true' : 'false'}">
                        <div class="path-action ${path.action}" title="${actionLabel}">${path.action}</div>
                        <div class="path-filename" title="${escapeHtml(fileName)}">${fileNameHtml}</div>
                        <div class="path-filepath" title="${escapeHtml(relativePath)}">${relativePathHtml}</div>
                        <div class="path-detail">
                            ${canViewDiff ? 
                                `<button class="detail-button" data-path="${escapeHtml(path.path)}" data-revision="${details.revision}">显示差异</button>` :
                                `<button class="detail-button" disabled>显示差异</button>`
                            }
                        </div>
                    </div>
                `;
            });
            
            html += `</div>`; // 关闭file-list-container
        } else {
            html += `
                <div class="file-list-container">
                    <div class="empty-state">
                        <div class="empty-icon">📂</div>
                        <div>没有找到变更文件</div>
                    </div>
                </div>
            `;
        }
        
        html += `</div>`; // 关闭detail-content-container
        
        logDetails.innerHTML = html;
        
        // 添加详细按钮点击事件
        document.querySelectorAll('.detail-button:not([disabled])').forEach(button => {
            button.addEventListener('click', (e) => {
                e.stopPropagation();
                const path = button.getAttribute('data-path');
                const revision = button.getAttribute('data-revision');
                
                vscode.postMessage({
                    command: 'viewFileDiff',
                    path: path,
                    revision: revision
                });
            });
        });
        
        // 添加AI分析按钮点击事件
        const aiAnalysisButton = document.getElementById('aiAnalysisButton');
        if (aiAnalysisButton) {
            aiAnalysisButton.addEventListener('click', (e) => {
                e.stopPropagation();
                const revision = aiAnalysisButton.getAttribute('data-revision');
                
                const visibleFiles=(details.paths || []).filter(p=>!showRelatedFilesOnly || p.isRelated);
                if(!visibleFiles.length) return;
                // 禁用按钮并显示加载状态
                aiAnalysisButton.disabled = true;
                aiAnalysisButton.textContent = '🔄 AI分析中...';
                
                // 发送包含可见文件列表的消息
                vscode.postMessage({
                    command: 'analyzeRevisionWithAIFiltered',
                    revision: revision,
                    visibleFiles: visibleFiles
                });
            });
        }
        
        // 添加"只显示相关文件"复选框的点击事件
        const showRelatedFilesOnlyCheckbox = document.getElementById('showRelatedFilesOnly');
        const sync=()=>{
            const items=Array.from(document.querySelectorAll('.path-item'));
            items.forEach(item=>{item.style.display=showRelatedFilesOnly && item.dataset.related!=='true'?'none':'';});
            const count=visibleCount();
            const label=document.querySelector('.file-count');
            if(label) label.textContent='共 '+items.length+' 项，显示 '+count+' 项';
            if(aiAnalysisButton) aiAnalysisButton.disabled=!count;
        };
        if(showRelatedFilesOnlyCheckbox){
            showRelatedFilesOnlyCheckbox.checked=showRelatedFilesOnly;
            showRelatedFilesOnlyCheckbox.addEventListener('change',()=>{showRelatedFilesOnly=showRelatedFilesOnlyCheckbox.checked;sync();});
        }
        sync();
    }

    // 筛选按钮点击事件
    filterButton.addEventListener('click', () => {
        const useDate = dateFilterToggle.checked;
        const revision = revisionFilter.value.trim();
        const author = authorFilter.value.trim();
        const content = contentFilter.value.trim();
        const startDate = startDateFilter.value.trim();
        const endDate = endDateFilter.value.trim();
        
        
        // 确保至少有一个筛选条件
        if (!useDate) {
            // 修订版本筛选模式下，确保至少有一个筛选条件
            if (!revision && !author && !content) {
                filterResult.textContent = '请至少输入一个筛选条件';
                return;
            }
        }
        
        // 发送筛选消息到扩展
        vscode.postMessage({
            command: 'filterLogs',
            revision: revision,
            author: author,
            content: content,
            startDate: startDate,
            endDate: endDate,
            useDate: useDate
        });
    });
    
    // 清除筛选按钮点击事件
    clearFilterButton.addEventListener('click', () => {
        
        // 清空筛选输入框
        revisionFilter.value = '';
        authorFilter.value = '';
        contentFilter.value = '';
        startDateFilter.value = localDay(threeDaysAgo);
        endDateFilter.value = localDay(today);
        dateFilterToggle.checked = false;
        revisionFilterSection.style.display = 'block';
        dateFilterSection.style.display = 'none';
        filterResult.textContent = '';
        
        // 刷新日志列表
        vscode.postMessage({
            command: 'clearFilters'
        });
    });
    
    // 添加回车键提交筛选
    function handleFilterKeyPress(e) {
        if (e.key === 'Enter') {
            filterButton.click();
        }
    }
    
    revisionFilter.addEventListener('keypress', handleFilterKeyPress);
    authorFilter.addEventListener('keypress', handleFilterKeyPress);
    contentFilter.addEventListener('keypress', handleFilterKeyPress);
    
    // 刷新按钮事件
    refreshButton.addEventListener('click', () => {
        vscode.postMessage({
            command: 'refresh'
        });
    });
    vscode.postMessage({command:'ready'});
})(); 