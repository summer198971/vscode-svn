(() => {
    const api = acquireVsCodeApi();
    const byId = id => document.getElementById(id);
    const send = (command, data = {}) => api.postMessage({ command, ...data });
    const files = byId('files');
    const message = byId('message');
    const prefix = byId('prefixInput');
    const search = byId('search');
    const changelist = byId('changelist');
    const selectAll = byId('selectAll');
    const previous = api.getState() ?? {};
    const checked = new Map(previous.checked);
    const previewList = byId('commitPreview');
    const collapsed = new Set(previous.collapsed);
    const hiddenTypes = new Set(previous.hiddenTypes);
    const hiddenSuffixes = new Set(previous.hiddenSuffixes);
    const types = { modified: '已修改', added: '新增', deleted: '已删除', unversioned: '未版本控制', missing: '丢失', conflict: '冲突',
        replaced: '已替换', unknown: '未知状态', obstructed: '类型变更' };
    const menus = { filter: 'filters', actions: 'commands', history: 'messages', prefix: 'prefixBox' };
    const basename = file => file.split(/[\\/]/).pop();
    const suffix = file => /\.[^.]+$/.exec(file.name)?.[0].toLowerCase() ?? '无后缀';
    const eligible = file => !['conflict', 'unknown', 'obstructed'].includes(file.type);
    const groupKey = file => file.changelist ? 'list:' + file.changelist : file.type === 'unversioned' ? 'new' : 'default';
    let entries = [];
    let visible = [];
    let focusable = [];
    let current;
    let request = 0;
    let previewTimer;
    let initialized = false;
    let allowEmpty = false;
    let loading = true;
    let busy = false;
    let generating = false;
    let appliedPrefix = previous.appliedPrefix ?? '';
    let requiredParents = [];
    let version;
    let undo = {};
    message.value = previous.draft ?? '';
    search.value = previous.search ?? '';
    prefix.value = previous.prefix ?? '';

    function save() {
        if (!initialized) { return; }
        api.setState({
            draft: message.value, prefix: prefix.value, appliedPrefix, checked: [...checked],
            search: search.value, changelist: changelist.value, hiddenTypes: [...hiddenTypes],
            hiddenSuffixes: [...hiddenSuffixes], collapsed: [...collapsed], current: current?.path
        });
    }

    function renderSelection(selected) {
        previewList.hidden = !selected.length;
        const parents = new Set();
        for (const file of selected) {
            let name = file.path;
            for (;;) {
                const index = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
                if (index <= 0) { break; }
                name = name.slice(0, index);
                parents.add(name);
            }
        }
        const required = [...requiredParents, ...entries.filter(file => !checked.has(file.path) &&
            parents.has(file.path) && !file.copied && file.props !== 'modified' && ['added', 'unversioned'].includes(file.type))];
        previewList.querySelector('summary').textContent = '提交清单 · 已选 ' + selected.length + ' 项' +
            (required.length ? '，必要父目录 ' + required.length + ' 项' : '');
        previewList.querySelector('pre').textContent = [...required, ...selected].map(file => file.commitName).join('\n');
    }

    function element(tag, className, text) {
        const node = document.createElement(tag);
        node.className = className;
        if (text !== undefined) { node.textContent = text; }
        return node;
    }

    function checkbox(title, change) {
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.setAttribute('aria-label', title);
        input.onclick = event => event.stopPropagation();
        input.onchange = () => change(input.checked);
        return input;
    }

    function popup(active) {
        for (const [key, id] of Object.entries(menus)) {
            byId(id).hidden = key !== active;
            byId(key).setAttribute('aria-expanded', String(key === active));
        }
    }

    for (const [key, id] of Object.entries(menus)) {
        byId(key).onclick = () => {
            popup(byId(id).hidden ? key : undefined);
            if (!byId('prefixBox').hidden) { prefix.focus(); }
        };
    }
    document.addEventListener('mousedown', event => {
        if (!event.target.closest('.popup, [aria-expanded]')) { popup(); }
    });

    function filterGroup(id, values, excluded) {
        const container = byId(id);
        container.replaceChildren();
        const counts = new Map();
        for (const value of values) { counts.set(value, (counts.get(value) ?? 0) + 1); }
        for (const key of [...excluded]) {
            if (!counts.has(key)) { excluded.delete(key); }
        }
        for (const [key, count] of counts) {
            const name = id === 'statuses' ? types[key] : key;
            const label = element('label', '');
            const input = checkbox(name, active => {
                if (active) { excluded.delete(key); } else { excluded.add(key); }
                render();
            });
            input.checked = !excluded.has(key);
            label.append(input, name + ' (' + count + ')');
            container.append(label);
        }
    }

    function filters(initialChangelist) {
        filterGroup('statuses', entries.map(file => file.type), hiddenTypes);
        filterGroup('suffixes', entries.map(suffix).sort(), hiddenSuffixes);
        const choice = initialChangelist ?? changelist.value;
        changelist.replaceChildren(new Option('全部变更列表', ''));
        for (const name of new Set(entries.map(file => file.changelist))) {
            changelist.add(new Option(name || '未分组', name ? 'list:' + name : 'none'));
        }
        changelist.value = choice;
        if (changelist.selectedIndex < 0) { changelist.selectedIndex = 0; }
    }

    function select(items, active) {
        for (const file of items.filter(eligible)) {
            if (active) { checked.set(file.path, file.signature); } else { checked.delete(file.path); }
        }
        sync();
    }

    function mark(input, items) {
        const candidates = items.filter(eligible);
        const count = candidates.filter(file => checked.has(file.path)).length;
        input.disabled = !candidates.length || busy || loading;
        input.indeterminate = count > 0 && count < candidates.length;
        input.checked = count > 0 && count === candidates.length;
    }

    function sync() {
        const locked = busy || loading;
        const selected = visible.filter(file => checked.has(file.path));
        renderSelection(selected);
        mark(selectAll, visible);
        for (const group of files.querySelectorAll('.group')) { mark(group.querySelector('input'), group.items); }
        for (const file of focusable) {
            file.input.checked = checked.has(file.path);
            file.input.disabled = locked || !eligible(file);
        }
        byId('selection').textContent = '已选 ' + checked.size + ' / ' + visible.length;
        byId('generate').disabled = locked || !checked.size;
        byId('generate').lastChild.textContent = generating ? '生成中…' : 'AI 生成';
        byId('submit').disabled = locked || !checked.size || (!allowEmpty && !message.value.trim());
        byId('submit').textContent = busy && !generating ? '处理中…' : '提交';
        byId('cancel').disabled = busy;
        byId('refresh').disabled = locked;
        byId('actions').disabled = locked || (!entries.length && !Object.keys(undo).length);
        byId('history').disabled = busy || !byId('messages').childElementCount;
        byId('prefix').disabled = busy;
        message.readOnly = busy && !generating;
        search.disabled = locked;
        byId('filter').disabled = locked;
        byId('clear').disabled = locked;
        prefix.disabled = busy;
        const enabled = {
            setChangelist: selected.some(file => file.type !== 'unversioned' && !file.directory),
            removeChangelist: selected.some(file => file.changelist),
            revertFiles: selected.some(file => ['modified', 'missing', 'deleted'].includes(file.type)),
            deleteFiles: selected.some(file => !['deleted', 'missing'].includes(file.type) && !file.directory),
            fileLog: current && !['added', 'unversioned'].includes(current.type),
            ignoreLocal: current && eligible(current) && current.displayName !== '.' && current.type !== 'deleted',
            ignoreShared: current?.type === 'unversioned', ...undo
        };
        for (const button of document.querySelectorAll('[data-action]')) {
            const action = button.dataset.action;
            button.disabled = locked || !enabled[action];
            if (action.startsWith('unignore')) {
                button.hidden = !undo[action];
                button.title = undo[action] ?? '';
            }
        }
        save();
    }

    function preview(file) {
        if (current?.row) { current.row.classList.remove('current'); }
        current = file;
        request++;
        clearTimeout(previewTimer);
        byId('diff').replaceChildren();
        byId('stats').replaceChildren();
        byId('compare').disabled = !file || file.propertyOnly || file.directory || ['unknown', 'obstructed'].includes(file.type);
        byId('filename').textContent = file ? (file.displayName === '.' ? file.name : file.displayName) : '差异预览';
        byId('filename').title = file?.path ?? '';
        byId('notice').hidden = false;
        byId('notice').textContent = file ? '正在读取差异…' : '选择一项变更以查看差异';
        if (file) {
            file.row.classList.add('current');
            previewTimer = setTimeout(() => send('preview', { file: file.path, request }), 75);
        }
        sync();
    }

    function renderDiff(data) {
        if (data.request !== request) { return; }
        if (data.directory) { byId('compare').disabled = true; }
        const warning = current?.label === '停止托管' ? '提交后将从仓库删除，保留当前本地内容。请核对父目录的团队忽略属性。'
            : current?.dirty ? '预览为磁盘内容，提交或生成日志前需要保存编辑器里的改动。' : '';
        const notice = byId('notice');
        notice.textContent = [warning, data.notice, data.truncated ? '仅预览前 3000 行或 512 KB。' : ''].filter(Boolean).join(' ');
        notice.hidden = !notice.textContent;
        if (!data.diff) { return; }
        const code = element('div', 'code');
        const lines = data.diff.replace(/\n$/, '').split(/\r?\n/);
        const width = number => String(number).padStart(5);
        let before = 0, after = 0, added = 0, removed = 0, inHunk = false;
        for (const text of lines) {
            const match = /^(?:@@|##) -(\d+)(?:,\d+)? \+(\d+)/.exec(text);
            let left = '', right = '', style = 'meta';
            if (match) {
                before = Number(match[1]);
                after = Number(match[2]);
                inHunk = true;
            } else if (inHunk && text.startsWith('+')) {
                right = after++;
                style = 'plus';
                added++;
            } else if (inHunk && text.startsWith('-')) {
                left = before++;
                style = 'minus';
                removed++;
            } else if (inHunk && text.startsWith(' ')) {
                left = before++;
                right = after++;
                style = '';
            } else if (/^(Index: |={5}|_{5}|--- |\+\+\+ )/.test(text)) {
                inHunk = false;
                continue;
            }
            const line = element('div', 'line ' + style, text);
            line.dataset.lines = width(left) + ' ' + width(right);
            code.append(line);
        }
        byId('diff').replaceChildren(code);
        if (added || removed) {
            byId('stats').append(element('span', 'plus', '+' + added), element('span', 'minus', '−' + removed));
        }
    }

    function fileRow(file) {
        const row = element('div', 'row ' + file.type);
        file.row = row;
        file.input = checkbox(file.displayName, active => select([file], active));
        const directory = file.displayName.slice(0, -file.name.length).replace(/[\\/]$/, '');
        row.title = file.path + ' · ' + file.label;
        row.append(file.input, element('span', 'name', file.name + (file.directory ? '/' : '')), element('span', 'path', directory), element('span', 'status', file.label));
        row.onclick = () => { files.focus({ preventScroll: true }); preview(file); };
        row.ondblclick = event => {
            if (event.target !== file.input) { byId('compare').click(); }
        };
        return row;
    }

    function render() {
        const term = search.value.trim().toLowerCase();
        visible = entries.filter(file => !hiddenTypes.has(file.type) && !hiddenSuffixes.has(suffix(file))
            && (!changelist.value || (changelist.value === 'none' ? !file.changelist : groupKey(file) === changelist.value))
            && file.displayName.toLowerCase().includes(term));
        const selected = new Map(checked);
        checked.clear();
        const groups = new Map();
        for (const file of visible) {
            if (selected.get(file.path) === file.signature && eligible(file)) { checked.set(file.path, file.signature); }
            const key = groupKey(file);
            if (!groups.has(key)) { groups.set(key, []); }
            groups.get(key).push(file);
        }
        const content = document.createDocumentFragment();
        focusable = [];
        for (const [key, items] of [...groups].sort(([first], [second]) => first.localeCompare(second))) {
            const name = key === 'default' ? '默认变更列表' : key === 'new' ? '未版本控制' : items[0].changelist;
            const closed = collapsed.has(key);
            const group = element('div', closed ? 'group collapsed' : 'group');
            group.items = items;
            const button = element('button', '', name);
            button.setAttribute('aria-expanded', String(!closed));
            group.onclick = () => {
                if (closed) { collapsed.delete(key); } else { collapsed.add(key); }
                render();
            };
            group.append(checkbox(name, active => select(items, active)), button, element('span', '', String(items.length)));
            content.append(group);
            if (!closed) {
                for (const file of items) {
                    focusable.push(file);
                    content.append(fileRow(file));
                }
            }
        }
        files.replaceChildren(content);
        byId('count').textContent = String(visible.length);
        byId('clear').hidden = !(term || hiddenTypes.size || hiddenSuffixes.size || changelist.value);
        byId('filter').classList.toggle('active', !byId('clear').hidden);
        byId('state').hidden = !!visible.length;
        byId('state').textContent = entries.length ? '没有匹配的变更' : '没有可提交的变更';
        preview(focusable.find(file => file.path === current?.path) ?? focusable.find(file => !file.propertyOnly) ?? focusable[0]);
    }

    function accept(data) {
        entries = data.files;
        requiredParents = data.requiredParents;
        version = data.version;
        undo = data.undo;
        for (const file of entries) {
            file.name = basename(file.displayName === '.' ? data.target : file.displayName);
            file.signature = JSON.stringify([file.type, file.item, file.props, file.copied, file.movedFrom, file.movedTo]);
        }
        byId('target').querySelector('span').textContent = basename(data.target);
        byId('target').title = data.target + ' · 切换工作副本';
        byId('excluded').textContent = data.excluded ? '已过滤 ' + data.excluded + ' 项' : '';
        allowEmpty = data.allowEmpty;
        if (!initialized) {
            prefix.value = previous.prefix ?? data.prefixes[0] ?? '';
            current = entries.find(file => file.path === previous.current);
            if (!previous.checked && data.single && entries.length && eligible(entries[0]) && entries[0].type !== 'deleted') {
                checked.set(entries[0].path, entries[0].signature);
            }
        }
        byId('prefixes').replaceChildren(...data.prefixes.map(value => new Option(value, value)));
        byId('messages').replaceChildren();
        for (const text of new Set(data.history.filter(Boolean))) {
            const button = element('button', '', text);
            button.title = text;
            button.onclick = () => { popup(); message.value = text; appliedPrefix = ''; message.focus(); sync(); };
            byId('messages').append(button);
        }
        filters(initialized ? undefined : previous.changelist);
        initialized = true;
        render();
    }

    function reset() {
        search.value = '';
        hiddenTypes.clear();
        hiddenSuffixes.clear();
        changelist.value = '';
        filters();
        render();
        popup();
    }

    byId('compare').onclick = () => send('open', { file: current.path });
    byId('target').onclick = () => send('choose');
    byId('log').onclick = () => send('log');
    byId('commit').onclick = () => files.focus();
    byId('cancel').onclick = () => send('cancel');
    byId('refresh').onclick = () => send('refresh');
    byId('clear').onclick = byId('reset').onclick = reset;
    byId('allSuffixes').onclick = () => { hiddenSuffixes.clear(); filters(); render(); };
    byId('noSuffixes').onclick = () => { entries.forEach(file => hiddenSuffixes.add(suffix(file))); filters(); render(); };
    selectAll.onchange = () => select(visible, selectAll.checked);
    search.oninput = render;
    changelist.onchange = render;
    prefix.oninput = save;
    message.oninput = () => {
        save();
        byId('submit').disabled = busy || loading || !checked.size || (!allowEmpty && !message.value.trim());
    };
    byId('applyPrefix').onclick = () => {
        const value = prefix.value.trim();
        if (!value) { return; }
        if (appliedPrefix && message.value.startsWith(appliedPrefix + '\n')) {
            message.value = message.value.slice(appliedPrefix.length + 1);
        } else if (message.value === appliedPrefix) {
            message.value = '';
        }
        appliedPrefix = value;
        message.value = value + '\n' + message.value;
        send('savePrefix', { message: value });
        popup();
        message.focus();
        sync();
    };
    for (const button of document.querySelectorAll('[data-action]')) {
        button.onclick = () => {
            popup();
            send(button.dataset.action, { files: [...checked.keys()], file: current?.path, version });
        };
    }
    byId('submit').onclick = () => {
        busy = true;
        sync();
        send('commit', { files: [...checked.keys()], message: message.value, version });
    };
    byId('generate').onclick = () => {
        generating = busy = true;
        sync();
        send('generate', { files: [...checked.keys()], draft: message.value, prefix: prefix.value.trim(), version });
    };
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape') { popup(); }
        if (event.key === 'F5') { event.preventDefault(); byId('refresh').click(); }
        if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            byId('submit').click();
        }
    });
    files.onkeydown = event => {
        if (!current || event.target !== files || event.ctrlKey || event.metaKey) { return; }
        if (event.key === 'Enter') { byId('compare').click(); }
        if (event.key === ' ') { event.preventDefault(); current.input.click(); }
        const offset = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
        const next = focusable[focusable.indexOf(current) + offset];
        if (offset && next) {
            event.preventDefault();
            preview(next);
            next.row.scrollIntoView({ block: 'nearest' });
        }
    };
    window.addEventListener('message', ({ data }) => {
        switch (data.command) {
            case 'loading': loading = true; sync(); break;
            case 'changes': loading = false; accept(data); break;
            case 'failed':
                loading = false;
                entries = [];
                render();
                byId('state').textContent = '读取变更失败，请刷新重试。\n' + data.error;
                break;
            case 'preview': renderDiff(data); break;
            case 'undoIgnore': undo = data.undo; sync(); break;
            case 'busy': busy = data.active; if (!busy) { generating = false; } sync(); break;
            case 'generated':
                if (data.message && message.value === data.draft && prefix.value.trim() === data.prefix) {
                    appliedPrefix = data.prefix;
                    message.value = (appliedPrefix ? appliedPrefix + '\n' : '') + data.message;
                }
                sync();
                break;
            case 'committed':
                message.value = appliedPrefix = '';
                checked.clear();
                sync();
                break;
        }
    });
    send('ready');
})();
