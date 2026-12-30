(() => {
    const api = acquireVsCodeApi();
    const byId = id => document.getElementById(id);
    const send = (command, data = {}) => api.postMessage({ command, ...data });
    const list = byId('revisions');
    const files = byId('files');
    const branches = byId('branches');
    const popup = byId('popup');
    const sidebar = byId('sidebar');
    const more = byId('more');
    const state = byId('state');
    const authors = new Set();
    const paths = new Set();
    let current = '';
    let scope = '';
    let choices = [];
    let selected;
    let file;
    let visible = [];
    let activeFilter;
    let analyzing = false;
    let loading = false;
    let canLoad = false;
    let retry = false;
    const labels = { A: '新增', M: '修改', D: '删除', R: '替换' };

    function element(tag, text, className = '') {
        const node = document.createElement(tag);
        node.className = className;
        node.textContent = text;
        return node;
    }

    function select(container, item) {
        const old = container.querySelector('[aria-selected=true]');
        if (old) {
            old.setAttribute('aria-selected', 'false');
            old.tabIndex = -1;
        }
        item.setAttribute('aria-selected', 'true');
        item.tabIndex = 0;
        container.tabIndex = -1;
        if (container.contains(document.activeElement)) { item.focus({ preventScroll: true }); }
        item.scrollIntoView({ block: 'nearest' });
    }

    function option(container, className, title, activate) {
        const item = element('div', '', className);
        item.setAttribute('role', 'option');
        item.tabIndex = -1;
        item.title = title;
        item.onclick = () => {
            select(container, item);
            activate();
        };
        container.append(item);
        return item;
    }

    function showBranches() {
        const needle = byId('branchSearch').value.toLowerCase().trim();
        branches.replaceChildren();
        for (const name of choices) {
            if (!name.toLowerCase().includes(needle)) { continue; }
            const item = option(branches, 'branch', name, () => {
                scope = name === current ? '' : name;
                closeFilters();
                apply();
            });
            const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            icon.setAttribute('viewBox', '0 0 16 16');
            const line = document.createElementNS(icon.namespaceURI, 'path');
            line.setAttribute('d', 'M4 5v6m0-2c0-3 8 0 8-4M2 3a2 2 0 1 0 4 0 2 2 0 1 0-4 0M2 13a2 2 0 1 0 4 0 2 2 0 1 0-4 0M10 3a2 2 0 1 0 4 0 2 2 0 1 0-4 0');
            icon.append(line);
            item.append(icon, element('span', name));
            if (name === current) { item.append(element('small', '当前')); }
            if (name === (scope || current)) { select(branches, item); }
        }
        if (!branches.children.length) { branches.append(element('small', '没有匹配的路径')); }
        else if (!branches.querySelector('[aria-selected=true]')) { branches.firstChild.tabIndex = 0; }
    }

    function dateLabel(value, full = false) {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) { return ''; }
        if (full) { return date.toLocaleString('zh-CN', { hour12: false }); }
        const today = new Date();
        const yesterday = new Date();
        yesterday.setDate(today.getDate() - 1);
        const day = date.toDateString();
        const label = day === today.toDateString() ? '今天' : day === yesterday.toDateString() ? '昨天' :
            date.toLocaleDateString('zh-CN', { year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric', month: '2-digit', day: '2-digit' });
        return label + ' ' + date.toTimeString().slice(0, 5);
    }

    function renderDetails() {
        files.replaceChildren();
        files.scrollTop = 0;
        file = undefined;
        const related = change => change.path === selected.scope || (selected.directory &&
            (selected.scope === '/' || change.path.startsWith(selected.scope + '/')));
        visible = selected?.paths.filter(change => !byId('related').checked || related(change)) ?? [];
        byId('changed').textContent = '变更 ' + (selected ? visible.length + '/' + selected.paths.length : '');
        byId('compare').disabled = true;
        byId('aiAnalysisButton').disabled = analyzing || !visible.some(change => change.kind !== 'dir');
        byId('aiAnalysisButton').textContent = analyzing ? '分析中…' : 'AI 分析';
        for (const change of visible) {
            const split = change.path.lastIndexOf('/');
            const origin = change.source ? '复制自 ' + change.source + '@' + change.sourceRevision : '';
            const item = option(files, 'file path-item', [change.path, origin].filter(Boolean).join('\n'), () => {
                file = change;
                byId('compare').disabled = change.kind === 'dir' && !change.properties;
            });
            item.classList.toggle('related', related(change));
            item.append(element('small', origin ? '复制' : labels[change.action] || change.action, 'action ' + change.action),
                element('span', (change.path.slice(split + 1) || '/') + (change.kind === 'dir' ? '/' : ''), 'filename'),
                element('small', change.path.slice(0, split) || '/'));
            if (change.kind !== 'dir' || change.properties) { item.ondblclick = compare; }
        }
        if (visible.length) { files.firstChild.click(); }
        else if (selected) { files.append(element('small', '没有匹配的变更路径')); }
        byId('message').textContent = selected ? selected.message || '无提交说明' : '';
        byId('metadata').hidden = !selected;
        byId('copy').textContent = selected ? 'r' + selected.revision : '';
        byId('info').textContent = selected ? (selected.author || '未知用户') + ' 于 ' + dateLabel(selected.date, true) : '';
        byId('message').parentNode.scrollTop = 0;
    }

    function compare() {
        if (selected && file && (file.kind !== 'dir' || file.properties)) { send('viewFileDiff', { revision: selected.revision, path: file.path }); }
    }

    function suggest(set, id, value) {
        if (value && !set.has(value) && set.size < 500) {
            set.add(value);
            byId(id).append(new Option(value, value));
        }
    }

    function appendLogs(data) {
        if (!data.append) {
            list.replaceChildren();
            list.scrollTop = 0;
            selected = undefined;
            renderDetails();
            for (const id of ['authors', 'paths']) { byId(id).replaceChildren(); }
            authors.clear();
            paths.clear();
        }
        for (const path of data.paths || []) { suggest(paths, 'paths', path); }
        const local = Number(data.local?.split('–').pop());
        for (const entry of data.logEntries) {
            suggest(authors, 'authors', entry.author);
            const newer = local && Number(entry.revision) > local;
            const title = entry.message + '\n' + dateLabel(entry.date, true) + (newer ? ' · 高于本地 r' + data.local : '');
            const item = option(list, 'revision', title, () => {
                send('selectRevision', { revision: entry.revision });
            });
            if (entry.revision === data.selectedRevision) { select(list, item); }
            item.append(element('i', ''), element('span', entry.message.trim().split(/\r?\n/)[0] || '无提交说明', 'summary'),
                element('span', entry.author || '未知用户', 'author'), element('time', dateLabel(entry.date)),
                element('span', 'r' + entry.revision, newer ? 'newer' : ''));
        }
        canLoad = data.hasMoreLogs;
        state.hidden = !!list.children.length;
        state.textContent = canLoad ? '本批没有匹配记录，可继续向前查找' : '没有匹配的日志';
        byId('count').textContent = data.count + ' 条记录' + (data.filterDescription ? ' · ' + data.filterDescription : '');
        byId('count').title = byId('count').textContent;
    }

    function closeFilters() {
        popup.hidden = true;
        sidebar.classList.remove('open');
        activeFilter = undefined;
    }

    function apply(refresh = false) {
        closeFilters();
        const valueOf = id => byId(id).value.trim();
        const startDate = valueOf('start'), endDate = valueOf('end');
        let revision = valueOf('revision'), content = valueOf('search');
        if (!revision && /^r?\d+(?:\s*[:-]\s*r?\d+)?(?:,\s*r?\d+(?:\s*[:-]\s*r?\d+)?)*$/i.test(content)) {
            revision = content;
            content = '';
        }
        const filters = { scope, revision, content, startDate, endDate, useDate: !!(startDate || endDate),
            author: valueOf('author'), path: valueOf('path') };
        const values = { branch: scope, version: revision, user: filters.author,
            date: [startDate, endDate].filter(Boolean).join(' 至 '), file: filters.path };
        for (const button of document.querySelectorAll('[data-filter]')) {
            const value = values[button.dataset.filter];
            button.classList.toggle('active', !!value);
            button.title = value || button.textContent;
        }
        send('filterLogs', { ...filters, refresh });
    }

    for (const button of document.querySelectorAll('[data-filter]')) {
        button.onclick = () => {
            const id = button.dataset.filter;
            if (activeFilter === id) { closeFilters(); return; }
            closeFilters();
            if (id === 'branch') {
                sidebar.classList.add('open');
                byId('branchSearch').focus();
                return;
            }
            activeFilter = id;
            for (const name of ['version', 'user', 'date', 'file']) { byId(name).hidden = name !== id; }
            popup.hidden = false;
            byId(id).querySelector('input').focus();
        };
    }
    document.addEventListener('pointerdown', event => {
        if (!event.target.closest('#sidebar, #popup, [data-filter]')) { closeFilters(); }
    });
    byId('recent').onclick = () => {
        const today = new Date();
        const localDay = date => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'),
            String(date.getDate()).padStart(2, '0')].join('-');
        byId('end').value = localDay(today);
        today.setDate(today.getDate() - 2);
        byId('start').value = localDay(today);
        apply();
    };
    byId('resetField').onclick = () => {
        byId(activeFilter).querySelectorAll('input').forEach(input => input.value = '');
        apply();
    };
    byId('clear').onclick = () => {
        byId('filters').reset();
        byId('branchSearch').value = '';
        scope = '';
        showBranches();
        apply();
    };
    byId('filters').onsubmit = event => { event.preventDefault(); apply(); };
    byId('search').addEventListener('search', () => { if (!byId('search').value) { apply(); } });
    byId('branchSearch').oninput = showBranches;
    byId('commit').onclick = () => send('openChanges');
    byId('target').onclick = () => send('chooseWorkingCopy');
    byId('refresh').onclick = () => apply(true);
    byId('log').onclick = () => list.querySelector('[aria-selected=true]')?.focus();
    byId('related').onchange = renderDetails;
    byId('compare').onclick = compare;
    byId('copy').onclick = () => send('copy', { revision: selected.revision });
    byId('aiAnalysisButton').onclick = () => {
        analyzing = true;
        byId('aiAnalysisButton').disabled = true;
        byId('aiAnalysisButton').textContent = '分析中…';
        send('analyzeRevisionWithAIFiltered', { revision: selected.revision, visibleFiles: visible.map(({ path }) => ({ path })) });
    };
    more.onclick = () => {
        if (!loading) { retry && !canLoad ? apply(true) : send('loadMoreLogs'); }
    };
    document.addEventListener('keydown', event => {
        if (event.isComposing) { return; }
        const container = event.target.closest('[role=listbox]');
        const item = event.target.closest('[role=option]');
        if (event.key === 'Escape') { closeFilters(); byId('log').click(); }
        else if (event.key === 'F5') { apply(true); }
        else if ((event.ctrlKey || event.metaKey) && event.key === 'f') { byId('search').select(); }
        else if (event.target === byId('branchSearch') && event.key === 'Enter') { branches.querySelector('[role=option]')?.click(); }
        else if (!container) { return; }
        else if (event.key === 'Enter' || event.key === ' ') {
            if (container === files) { compare(); }
            else if (container === list) { files.querySelector('[role=option]')?.focus(); }
            else { item?.click(); }
        } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
            const next = { ArrowDown: item?.nextElementSibling, ArrowUp: item?.previousElementSibling,
                Home: container.firstChild, End: container.lastChild }[event.key];
            if (next) { next.focus(); if (container !== branches) { next.click(); } }
            else if (container === list && event.key === 'ArrowDown' && canLoad) { more.click(); }
        } else { return; }
        event.preventDefault();
    });

    window.addEventListener('message', ({ data }) => {
        switch (data.command) {
            case 'updateLocalRevision':
                current = data.current;
                choices = [current];
                byId('warning').hidden = true;
                byId('localRevisionNumber').textContent = '本地基线 r' + data.localRevision + ' · 最后修改 r' + data.changed;
                byId('localRevisionNumber').title = current + ' · ' + byId('localRevisionNumber').textContent;
                showBranches();
                return;
            case 'remoteChanges': {
                const box = byId('remoteChanges');
                box.hidden = !data.paths.length && !data.error;
                box.querySelector('summary').textContent = data.error || '远端待更新 ' + data.paths.length + ' 项';
                box.querySelector('pre').textContent = data.paths.join('\n');
                if (!data.paths.length) { box.open = false; }
                return;
            }
            case 'scopes': choices = data.paths; showBranches(); return;
            case 'scopeWarning': byId('warning').hidden = false; return;
            case 'showRevisionDetails':
                selected = data.details && { ...data.details, scope: data.targetSvnRelativePath, directory: data.isDirectory };
                renderDetails();
                return;
            case 'aiAnalysisComplete': analyzing = false; renderDetails(); return;
            case 'setLoading':
                loading = data.value;
                if (loading) {
                    retry = false;
                    if (!data.more) {
                        canLoad = false;
                        selected = undefined;
                        list.replaceChildren();
                        renderDetails();
                        byId('count').textContent = '';
                    }
                    state.hidden = !!list.children.length;
                    state.textContent = '正在加载日志…';
                }
                break;
            case 'updateLogList': appendLogs(data); break;
            case 'filterResult':
                retry = true;
                canLoad = data.more;
                state.hidden = false;
                state.textContent = '加载失败，' + data.error;
                break;
            default: return;
        }
        state.classList.toggle('error', retry);
        more.hidden = !retry && !canLoad;
        more.disabled = loading;
        more.textContent = loading ? '加载中…' : retry ? '重试' : '加载更多';
    });
    send('ready');
})();
