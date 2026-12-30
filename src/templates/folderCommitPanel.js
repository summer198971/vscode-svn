(function() {
    const vscode = acquireVsCodeApi();

    // 是否允许空提交信息（来自扩展配置）
    const allowEmptyCommitMessage = {{ALLOW_EMPTY_COMMIT_MESSAGE}};

    // 从状态中恢复或初始化
    const previousState = vscode.getState() || {
        selectedFiles: [],
        enabledTypes: ['modified', 'added', 'deleted', 'unversioned', 'missing', 'conflict', 'unknown', 'obstructed', 'replaced'],
        selectedExtensions: [],
        selectedChangelist: ''
    };

    let appliedPrefix=previousState.appliedPrefix ?? document.getElementById('prefixInput').value.trim();
    let selectedFiles = new Set(previousState.selectedFiles);
    let enabledTypes = new Set(previousState.enabledTypes);
    let selectedExtensions = new Set(previousState.selectedExtensions);
    // changelist 筛选：''=全部，'__ungrouped__'=未分组，其余为名称（issue #21）
    let selectedChangelist = previousState.selectedChangelist || '';

    // 保存状态的函数
    function saveState() {
        vscode.setState({
            draft:document.getElementById('commitMessage').value, prefix:document.getElementById('prefixInput').value, appliedPrefix,
            selectedFiles: Array.from(selectedFiles),
            enabledTypes: Array.from(enabledTypes),
            selectedExtensions: Array.from(selectedExtensions),
            selectedChangelist: selectedChangelist
        });
    }
    
    // 在状态变化的地方调用 saveState
    function toggleFileType(type) {
        if (enabledTypes.has(type)) {
            enabledTypes.delete(type);
            document.getElementById(type + '-checkbox').checked = false;
        } else {
            enabledTypes.add(type);
            document.getElementById(type + '-checkbox').checked = true;
        }
        updateFileList();
        saveState();  // 保存状态
    }
    
    // 修改文件选择函数
    function toggleAllFiles(checked) {
        const visibleFiles = Array.from(document.querySelectorAll('.file-item'))
            .filter(item => item.style.display !== 'none' && !item.querySelector('.file-checkbox').disabled)
            .map(item => item.getAttribute('data-path'));
        
        if (checked) {
            visibleFiles.forEach(path => selectedFiles.add(path));
        } else {
            visibleFiles.forEach(path => selectedFiles.delete(path));
        }
        updateCheckboxes();
        saveState();  // 保存状态
    }
    
    // 同样在文件项的点击事件中添加状态保存
    function initializeFileItemEvents() {
        document.querySelectorAll('.file-item').forEach(item => {
            const checkbox = item.querySelector('.file-checkbox');
            const diffButton = item.querySelector('.diff-button');
            const sideBySideButton = item.querySelector('.side-by-side-button');
            const revertButton = item.querySelector('.revert-button');
            const deleteButton = item.querySelector('.delete-button');
            const filePath = item.getAttribute('data-path');

            if (checkbox) {
                checkbox.addEventListener('change', (e) => {
                    if (e.target.checked) {
                        selectedFiles.add(filePath);
                    } else {
                        selectedFiles.delete(filePath);
                    }
                    updateSelectAllCheckbox();
                    updateSelectedCount();
                    saveState();  // 保存状态
                });
            }

            if (diffButton) {
                diffButton.addEventListener('click', (e) => {
                    e.stopPropagation();
                    showDiff(filePath);
                });
            }

            if (sideBySideButton) {
                sideBySideButton.addEventListener('click', (e) => {
                    e.stopPropagation();
                    showSideBySideDiff(filePath);
                });
            }

            if (revertButton) {
                revertButton.addEventListener('click', (e) => {
                    e.stopPropagation();
                    revertFile(filePath);
                });
            }

            if (deleteButton) {
                deleteButton.addEventListener('click', (e) => {
                    e.stopPropagation();
                    deleteFile(filePath);
                });
            }

            // 双击文件项快速打开差异对比（issue #11）
            // 排除 checkbox / 操作按钮 / 链接等交互元素，避免误触发
            item.addEventListener('dblclick', (e) => {
                const target = e.target;
                if (target && target.closest && target.closest(
                    '.file-checkbox, .diff-button, .side-by-side-button, .revert-button, .delete-button, button, a, input'
                )) {
                    return;
                }
                // 防止双击选中文本造成视觉干扰
                if (window.getSelection) {
                    const sel = window.getSelection();
                    if (sel && sel.removeAllRanges) sel.removeAllRanges();
                }
                showDiff(filePath);
            });

            // 视觉提示：鼠标悬停时显示可双击
            item.style.cursor = item.style.cursor || 'default';
            item.title = item.title || '双击打开差异对比';
        });
    }
    
    // 在扩展筛选器变化时也保存状态
    function initializeExtensionFilter() {
        // 为新的标签式筛选添加事件监听
        const extensionTagsContainer = document.getElementById('extensionTagsContainer');
        const selectAllBtn = document.getElementById('selectAllExtensions');
        const clearAllBtn = document.getElementById('clearAllExtensions');
        
        if (selectAllBtn) {
            selectAllBtn.addEventListener('click', () => {
                // 选择所有后缀
                const allTags = document.querySelectorAll('.extension-tag');
                allTags.forEach(tag => {
                    const ext = tag.getAttribute('data-extension');
                    selectedExtensions.add(ext);
                    tag.classList.add('selected');
                });
                updateFileList();
                saveState();
            });
        }
        
        if (clearAllBtn) {
            clearAllBtn.addEventListener('click', () => {
                // 清除所有选择
                selectedExtensions.clear();
                document.querySelectorAll('.extension-tag').forEach(tag => {
                    tag.classList.remove('selected');
                });
                updateFileList();
                saveState();
            });
        }
        
        // 保持对旧select元素的兼容性（如果存在）
        const extensionFilter = document.getElementById('extensionFilter');
        if (extensionFilter) {
            extensionFilter.addEventListener('change', (e) => {
                selectedExtensions.clear();
                Array.from(e.target.selectedOptions).forEach(option => {
                    selectedExtensions.add(option.value);
                });
                updateFileList();
                saveState();
            });
        }
    }
    
    function initializeEventListeners() {
        // 类型过滤复选框
        document.getElementById('modified-checkbox').addEventListener('change', () => toggleFileType('modified'));
        document.getElementById('added-checkbox').addEventListener('change', () => toggleFileType('added'));
        document.getElementById('deleted-checkbox').addEventListener('change', () => toggleFileType('deleted'));
        document.getElementById('unversioned-checkbox').addEventListener('change', () => toggleFileType('unversioned'));
        document.getElementById('missing-checkbox').addEventListener('change', () => toggleFileType('missing'));

        // 全选复选框
        document.getElementById('selectAll').addEventListener('change', (e) => toggleAllFiles(e.target.checked));

        // 前缀相关
        document.getElementById('prefixSelect').addEventListener('change', updateCommitMessage);
        document.getElementById('applyPrefixButton').addEventListener('click', applyPrefix);

        // 批量操作按钮（恢复选中 / 删除选中）
        const revertSelectedButton = document.getElementById('revertSelectedButton');
        const deleteSelectedButton = document.getElementById('deleteSelectedButton');
        if (revertSelectedButton) {
            revertSelectedButton.addEventListener('click', revertSelected);
        }
        if (deleteSelectedButton) {
            deleteSelectedButton.addEventListener('click', deleteSelected);
        }

        // changelist 筛选与操作（issue #21）
        const changelistFilter = document.getElementById('changelistFilter');
        if (changelistFilter) {
            changelistFilter.value = selectedChangelist;
            // 恢复的选中值可能已不存在于选项中，此时回到"全部"
            if (changelistFilter.value !== selectedChangelist) {
                selectedChangelist = '';
                changelistFilter.value = '';
            }
            changelistFilter.addEventListener('change', (e) => {
                selectedChangelist = e.target.value;
                updateFileList();
                saveState();
            });
        }
        const setChangelistButton = document.getElementById('setChangelistButton');
        if (setChangelistButton) {
            setChangelistButton.addEventListener('click', assignChangelist);
        }
        const removeChangelistButton = document.getElementById('removeChangelistButton');
        if (removeChangelistButton) {
            removeChangelistButton.addEventListener('click', removeChangelist);
        }

        // 提交按钮
        document.getElementById('submitButton').addEventListener('click', submitCommit);
        document.getElementById('generateAIButton').addEventListener('click', generateAILog);

        // 初始化页面状态
        updateFileList();
        updateCheckboxes();
    }

    function updateFileList() {
        const fileItems = document.querySelectorAll('.file-item');
        let visibleCount = 0;

        fileItems.forEach(item => {
            const type = item.getAttribute('data-type');
            const fileName = item.querySelector('.file-name').textContent;
            const ext = fileName.includes('.') ?
                '.' + fileName.split('.').pop().toLowerCase() :
                '(无后缀)';

            const typeMatch = ['obstructed','unknown'].includes(type) || enabledTypes.has(type);
            const extensionMatch = selectedExtensions.size === 0 || selectedExtensions.has(ext);
            // changelist 筛选（issue #21）
            const itemChangelist = item.getAttribute('data-changelist');
            let changelistMatch;
            if (!selectedChangelist) {
                changelistMatch = true;
            } else if (selectedChangelist === '__ungrouped__') {
                changelistMatch = !itemChangelist;
            } else {
                changelistMatch = itemChangelist === selectedChangelist;
            }

            if (typeMatch && extensionMatch && changelistMatch) {
                item.style.display = '';
                visibleCount++;
            } else {
                item.style.display = 'none';
                const filePath = item.getAttribute('data-path');
                if (selectedFiles.has(filePath)) {
                    selectedFiles.delete(filePath);
                }
            }
        });

        updateCheckboxes();
    }

    function updateCheckboxes() {
        document.querySelectorAll('.file-item').forEach(item => {
            const filePath = item.getAttribute('data-path');
            const checkbox = item.querySelector('.file-checkbox');
            if (checkbox) {
                checkbox.checked = selectedFiles.has(filePath);
            }
        });
        updateSelectAllCheckbox();
        updateSelectedCount();
    }

    function updateSelectAllCheckbox() {
        const visibleFiles = Array.from(document.querySelectorAll('.file-item'))
            .filter(item => item.style.display !== 'none' && !item.querySelector('.file-checkbox').disabled)
            .map(item => item.getAttribute('data-path'));
        
        const allChecked = visibleFiles.length > 0 && 
            visibleFiles.every(path => selectedFiles.has(path));
        
        const selectAllCheckbox = document.getElementById('selectAll');
        if (selectAllCheckbox) {
            selectAllCheckbox.checked = allChecked;
            selectAllCheckbox.disabled = visibleFiles.length === 0;
        }
    }

    function showDiff(filePath) {
        vscode.postMessage({ command: 'showDiff', file: filePath });
    }

    function showSideBySideDiff(filePath) {
        vscode.postMessage({ command: 'showSideBySideDiff', file: filePath });
    }

    function submitCommit() {
        const message = document.getElementById('commitMessage').value;
        if (!message.trim() && !allowEmptyCommitMessage) {
            vscode.postMessage({
                command: 'showError',
                text: '请输入提交信息'
            });
            return;
        }
        
        const selectedFilesList = Array.from(selectedFiles);
        if (selectedFilesList.length === 0) {
            vscode.postMessage({
                command: 'showError',
                text: '请选择要提交的文件'
            });
            return;
        }

        vscode.postMessage({
            command: 'commit',
            message: message,
            files: selectedFilesList
        });
    }

    function generateAILog() {
        vscode.postMessage({ command: 'generateAILog',files:Array.from(selectedFiles),prefix:document.getElementById('prefixInput').value.trim(),draft:document.getElementById('commitMessage').value });
    }

    function applyPrefix() {
        const prefix = document.getElementById('prefixInput').value.trim();
        if (prefix) {
            vscode.postMessage({
                command: 'savePrefix',
                prefix: prefix
            });
            
            const message = document.getElementById('commitMessage');
            const old=appliedPrefix+'\n';
            const body=appliedPrefix && message.value.startsWith(old) ? message.value.slice(old.length) : message.value===appliedPrefix ? '' : message.value;
            message.value=prefix+'\n'+body;
            appliedPrefix=prefix;
            saveState();
        }
    }

    function updateCommitMessage() {
        const prefix = document.getElementById('prefixSelect').value;
        if (prefix) {
            document.getElementById('prefixInput').value = prefix;saveState();
        }
    }

    function revertFile(filePath) {
        vscode.postMessage({ command: 'revertFile', file: filePath });
    }

    function deleteFile(filePath) {
        vscode.postMessage({ command: 'deleteFile', file: filePath });
    }

    function revertSelected() {
        const files = Array.from(selectedFiles);
        if (files.length === 0) {
            return;
        }
        vscode.postMessage({ command: 'revertFiles', files: files });
    }

    function deleteSelected() {
        const files = Array.from(selectedFiles);
        if (files.length === 0) {
            return;
        }
        vscode.postMessage({ command: 'deleteFiles', files: files });
    }

    // 将选中的文件加入 changelist（issue #21）
    function assignChangelist() {
        const files = Array.from(selectedFiles);
        if (files.length === 0) {
            vscode.postMessage({ command: 'showError', text: '请先勾选要操作的文件' });
            return;
        }
        const nameInput = document.getElementById('changelistNameInput');
        const name = nameInput ? nameInput.value.trim() : '';
        if (!name) {
            vscode.postMessage({ command: 'showError', text: '请输入 changelist 名称' });
            return;
        }
        vscode.postMessage({ command: 'setChangelist', files: files, name: name });
    }

    // 将选中的文件移出 changelist（issue #21）
    function removeChangelist() {
        const files = Array.from(selectedFiles);
        if (files.length === 0) {
            vscode.postMessage({ command: 'showError', text: '请先勾选要操作的文件' });
            return;
        }
        vscode.postMessage({ command: 'removeChangelist', files: files });
    }

    // 更新已选数量提示与批量按钮可用状态
    function updateSelectedCount() {
        const count = selectedFiles.size;
        const preview=document.getElementById('commitPreview');
        const rows=Array.from(document.querySelectorAll('.file-item'));
        const chosen=rows.filter(item=>selectedFiles.has(item.dataset.path));
        const parents=new Set();
        for(const row of chosen) {
            let name=row.dataset.path;
            for(let i=Math.max(name.lastIndexOf('/'),name.lastIndexOf('\\'));i>0;i=Math.max(name.lastIndexOf('/'),name.lastIndexOf('\\'))) {
                name=name.slice(0,i);parents.add(name);
            }
        }
        const required=rows.filter(row=>!selectedFiles.has(row.dataset.path) && parents.has(row.dataset.path) && ['added','unversioned'].includes(row.dataset.type));
        preview.querySelector('summary').textContent='提交清单 · 已选 '+count+' 项，必要父目录 '+required.length+' 项';
        preview.querySelector('pre').textContent=[...required,...chosen].map(row=>row.dataset.name).join('\n');

        const countLabel = document.getElementById('selectedCount');
        const revertSelectedButton = document.getElementById('revertSelectedButton');
        const deleteSelectedButton = document.getElementById('deleteSelectedButton');

        if (countLabel) {
            countLabel.textContent = count > 0 ? `已选 ${count} 项` : '已选 0 项';
        }
        if (revertSelectedButton) {
            revertSelectedButton.disabled = count === 0;
        }
        if (deleteSelectedButton) {
            deleteSelectedButton.disabled = count === 0;
        }
    }

    function updateExtensionFilter() {
        const extensions = new Map(); // 使用Map来统计每个后缀的文件数量
        
        // 遍历所有文件项，收集所有后缀及其数量
        document.querySelectorAll('.file-item').forEach(item => {
            const fileName = item.querySelector('.file-name').textContent;
            const ext = fileName.includes('.') ? 
                '.' + fileName.split('.').pop().toLowerCase() : 
                '(无后缀)';
            
            extensions.set(ext, (extensions.get(ext) || 0) + 1);
        });

        // 更新标签式界面
        const extensionTagsContainer = document.getElementById('extensionTagsContainer');
        if (extensionTagsContainer) {
            const selectedValues = Array.from(selectedExtensions);
            
            // 后缀也是文件名的一部分，保留引号、尖括号等字面字符。
            extensionTagsContainer.replaceChildren();
            for (const [ext,count] of Array.from(extensions).sort(([a],[b])=>a.localeCompare(b))) {
                const tag=document.createElement('div');
                tag.className='extension-tag';
                tag.classList.toggle('selected',selectedValues.includes(ext));
                tag.dataset.extension=ext;
                tag.title='点击切换选择状态';
                tag.textContent=ext+' ';
                const badge=document.createElement('span');
                badge.className='file-count';
                badge.textContent='('+count+')';
                tag.appendChild(badge);
                extensionTagsContainer.appendChild(tag);
            }

            // 为每个标签添加点击事件
            extensionTagsContainer.querySelectorAll('.extension-tag').forEach(tag => {
                tag.addEventListener('click', () => {
                    const ext = tag.getAttribute('data-extension');
                    
                    if (selectedExtensions.has(ext)) {
                        selectedExtensions.delete(ext);
                        tag.classList.remove('selected');
                    } else {
                        selectedExtensions.add(ext);
                        tag.classList.add('selected');
                    }
                    
                    updateFileList();
                    saveState();
                });
            });
        }

        // 保持对旧select元素的兼容性（如果存在）
        const extensionFilter = document.getElementById('extensionFilter');
        if (extensionFilter) {
            const selectedValues = Array.from(selectedExtensions);
            extensionFilter.replaceChildren(...Array.from(extensions.keys()).sort()
                .map(ext=>new Option(ext,ext,false,selectedValues.includes(ext))));
        }
    }

    // 监听消息
    window.addEventListener('message', event => {
        const message = event.data;
        switch (message.command) {
            case 'setCommitMessage':
                if(document.getElementById('commitMessage').value===message.draft) {
                    document.getElementById('commitMessage').value=message.message;
                    appliedPrefix=message.prefix;saveState();
                }
                break;
            case 'getSelectedFiles':
                vscode.postMessage({
                    command: 'selectedFiles',
                    files: Array.from(selectedFiles)
                });
                break;
            case 'getCurrentPrefix':
                const prefixInput = document.getElementById('prefixInput');
                vscode.postMessage({
                    command: 'currentPrefix',
                    prefix: prefixInput ? prefixInput.value.trim() : ''
                });
                break;
            case 'setGeneratingStatus':
                const aiButton = document.getElementById('generateAIButton');
                if (message.status) {
                    aiButton.disabled = true;
                    aiButton.textContent = '生成中...';
                } else {
                    aiButton.disabled = false;
                    aiButton.textContent = '使用AI生成提交日志';
                }
                break;
        }
    });

    // 页面加载完成后初始化
    document.addEventListener('DOMContentLoaded', () => {
        for(const [id,key] of [['commitMessage','draft'],['prefixInput','prefix']]) {
            const input=document.getElementById(id);
            if(previousState[key]!==undefined) input.value=previousState[key];
            input.addEventListener('input',saveState);
        }
        for(const type of ['conflict','replaced']) document.getElementById(type+'-checkbox').addEventListener('change',()=>toggleFileType(type));
        for(const box of document.querySelectorAll('.checkbox-group input')) box.checked=enabledTypes.has(box.id.replace('-checkbox',''));
        // 清理已不在列表中的选中项（恢复/删除等操作后面板重建，路径可能已失效）
        const existingPaths = new Set(
            Array.from(document.querySelectorAll('.file-item')).filter(item=>!item.querySelector('.file-checkbox').disabled).map(item => item.getAttribute('data-path'))
        );
        Array.from(selectedFiles).forEach(path => {
            if (!existingPaths.has(path)) {
                selectedFiles.delete(path);
            }
        });
        saveState();

        initializeEventListeners();
        initializeFileItemEvents();
        initializeExtensionFilter();
        updateExtensionFilter();
        updateFileList();
        updateCheckboxes();
        updateSelectedCount();
    });
})(); 