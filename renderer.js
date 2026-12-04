const { ipcRenderer } = require('electron');

// DOM Elements
const connectButton = document.getElementById('connect');
const accessDbInput = document.getElementById('source-db');
const selectButton = document.getElementById('select-file');
const summaryText = document.getElementById('summary-text');
const sourceDb = document.getElementById('source-db');
const serverName = document.getElementById('server-name');
const serverUsername = document.getElementById('server-user-name');
const serverPassword = document.getElementById('server-password');
const serverDbName = document.getElementById('server-db-name');
const progressBar = document.getElementById('progress-bar');
const progressText = document.getElementById('progress-text');
const statusText = document.getElementById('status-text');
const currentRecord = document.getElementById('current-record');
const totalRecords = document.getElementById('total-records');
const currentTable = document.getElementById('current-table');

// Radio buttons
const mdRadio = document.getElementById('source-type-md');
const kaeverRadio = document.getElementById('source-type-kaever');

// Views
const viewSettings = document.getElementById('view-settings');

// ==================== INITIALIZATION ====================
document.addEventListener('DOMContentLoaded', () => {
    loadSettings();
    updateSourceHints();
});

// Source type change
if (mdRadio) mdRadio.addEventListener('change', () => { updateSourceHints(); accessDbInput.value = ''; renderTables([], ''); });
if (kaeverRadio) kaeverRadio.addEventListener('change', () => { updateSourceHints(); accessDbInput.value = ''; renderTables([], ''); });

function updateSourceHints() {
    const isMD = mdRadio && mdRadio.checked;
    if (isMD) {
        selectButton.innerHTML = '<i class="fas fa-folder mr-2"></i>Select Folder';
        accessDbInput.placeholder = 'Select folder containing .dbf files';
    } else {
        selectButton.innerHTML = '<i class="fas fa-file mr-2"></i>Select File';
        accessDbInput.placeholder = 'Select Access database file (.accdb/.mdb)';
    }
}

function getSourceType() {
    if (mdRadio && mdRadio.checked) return 'md';
    return 'kaever';
}

// Mapping is determined by source type: md → md3.json, kaever → kaever.json
function getMappingFile() {
    return getSourceType() === 'md' ? 'md3.json' : 'kaever.json';
}

// ==================== FILE SELECTION ====================
selectButton.addEventListener('click', () => {
    ipcRenderer.send('file-dialog', { type: getSourceType() });
});

ipcRenderer.on('file-dialog', (event, response) => {
    if (response && response.error) {
        logMessage(`Error: ${response.error}`, 'error');
        return;
    }
    if (response && response.path) {
        accessDbInput.value = response.path;
        logMessage(`Selected: ${response.path}`, 'info');
        loadTables();
    }
});

// ==================== IMPORT ====================
connectButton.addEventListener('click', () => {
    if (!sourceDb.value) {
        alert('Select a source database!');
        return;
    }
    if (!serverName.value || !serverUsername.value || !serverPassword.value || !serverDbName.value) {
        alert('All destination database fields are required');
        return;
    }

    const selectedTables = getSelectedTables();
    if (!tableList.length) {
        alert('No importable tables found in the source.');
        return;
    }
    if (!selectedTables.length) {
        alert('Select at least one table to import');
        return;
    }
    connectButton.disabled = true;
    connectButton.innerHTML = '<i class="fas fa-spinner fa-spin mr-2"></i>Importing...';
    summaryText.innerHTML = '';
    resetProgress();

    const data = {
        sourcetype: getSourceType(),
        sourcedb: sourceDb.value,
        server: serverName.value,
        user: serverUsername.value,
        pwd: serverPassword.value,
        destdb: serverDbName.value,
        mapping: getMappingFile(),
        tables: selectedTables
    };

    logMessage(`Starting ${getSourceType().toUpperCase()} import → ${serverDbName.value}`, 'info');
    ipcRenderer.send('connect-db', data);
});

ipcRenderer.on('connect-db', (event, msg) => {
    try {
        const data = JSON.parse(msg);
        handleResponse(data);
    } catch (e) {
        if (msg && msg.trim()) logMessage(msg, 'info');
    }
});

function handleResponse(data) {
    switch (data.type) {
        case 'info':
            logMessage(data.msg, 'info');
            break;
        case 'warning':
            logMessage(data.msg, 'warning');
            break;
        case 'error':
            logMessage(data.msg, 'error');
            enableImportButton();
            break;
        case 'progress':
            if (progressBar) progressBar.style.width = data.progress + '%';
            if (progressText) progressText.textContent = data.progress + '%';
            if (statusText) statusText.textContent = 'Importing...';
            if (currentRecord) currentRecord.textContent = data.currentRecord || '0';
            if (totalRecords) totalRecords.textContent = data.totalRecords || '0';
            if (currentTable) currentTable.textContent = data.currentTable || '-';
            break;
        case 'table_complete':
            logMessage(`${data.source} → ${data.dest}: ${data.msg}`, 'success');
            break;
        case 'complete':
            logMessage(data.msg || 'Import completed!', 'success');
            enableImportButton();
            if (progressBar) progressBar.style.width = '100%';
            if (progressText) progressText.textContent = '100%';
            if (statusText) statusText.textContent = 'Completed';
            break;
        default:
            logMessage(JSON.stringify(data), 'info');
    }
}

function resetProgress() {
    if (progressBar) progressBar.style.width = '0%';
    if (progressText) progressText.textContent = '0%';
    if (statusText) statusText.textContent = 'Starting...';
    if (currentRecord) currentRecord.textContent = '0';
    if (totalRecords) totalRecords.textContent = '0';
    if (currentTable) currentTable.textContent = '-';
}

function enableImportButton() {
    connectButton.disabled = false;
    connectButton.innerHTML = '<i class="fas fa-play-circle mr-2"></i>Import';
}

// ==================== TABLE SELECTION ====================
// Only tables whose source exists are listed. Unchecked tables are remembered per mapping file.
const tableListEl = document.getElementById('table-list');
const tableCountEl = document.getElementById('table-count');
const tableFilterEl = document.getElementById('table-filter');
let tableList = [];
function uncheckedKey() { return 'dbadmin.unchecked.' + getMappingFile(); }
function getUnchecked() {
    try { return new Set(JSON.parse(localStorage.getItem(uncheckedKey()) || '[]')); } catch (e) { return new Set(); }
}
function saveUnchecked() {
    const un = tableList.filter(t => !t.checked).map(t => t.dest);
    const old = getUnchecked();
    // keep remembered tables that are not in this source
    for (const d of old) if (!tableList.some(t => t.dest === d)) un.push(d);
    localStorage.setItem(uncheckedKey(), JSON.stringify(un));
}
function getSelectedTables() { return tableList.filter(t => t.checked).map(t => t.dest); }
function loadTables() {
    if (!sourceDb.value) { renderTables([], ''); return; }
    tableListEl.innerHTML = '<span class="text-gray-500 col-span-3"><i class="fas fa-spinner fa-spin mr-1"></i>Reading source...</span>';
    ipcRenderer.send('list-tables', { sourcetype: getSourceType(), sourcedb: sourceDb.value, mapping: getMappingFile() });
}
ipcRenderer.on('list-tables', (event, res) => {
    const un = getUnchecked();
    renderTables((res.tables || []).map(t => ({ ...t, checked: !un.has(t.dest) })), res.error || '');
});
function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function renderTables(list, error) {
    tableList = list;
    const q = (tableFilterEl.value || '').trim().toLowerCase();
    if (error) {
        tableListEl.innerHTML = `<span class="text-red-600 col-span-3">${escapeHtml(error)}</span>`;
    } else if (!list.length) {
        tableListEl.innerHTML = sourceDb.value
            ? '<span class="text-gray-500 col-span-3">No tables of the mapping found in this source.</span>'
            : '<span class="text-gray-500 col-span-3">Select a source to see the tables that can be imported.</span>';
    } else {
        tableListEl.innerHTML = list.map((t, i) => {
            const src = t.sources.map(s => s.name.replace(/\.dbf$/i, '')).join(', ');
            const hidden = q && !(t.dest.toLowerCase().includes(q) || src.toLowerCase().includes(q)) ? ' hidden' : '';
            const recs = t.sources.some(s => typeof s.records === 'number') ? ` (${t.records})` : '';
            return `<label class="flex items-start gap-2 truncate${hidden}" title="${escapeHtml(src)}">` +
                `<input type="checkbox" class="mt-1" data-i="${i}" ${t.checked ? 'checked' : ''}>` +
                `<span class="truncate"><b>${escapeHtml(t.dest)}</b>${recs}<br><span class="text-xs text-gray-500">${escapeHtml(src)}</span></span></label>`;
        }).join('');
    }
    updateTableCount();
}
function updateTableCount() {
    tableCountEl.textContent = tableList.length ? `(${getSelectedTables().length} of ${tableList.length} selected)` : '';
}
tableListEl.addEventListener('change', e => {
    const i = e.target && e.target.dataset ? e.target.dataset.i : undefined;
    if (i === undefined) return;
    tableList[Number(i)].checked = e.target.checked;
    saveUnchecked();
    updateTableCount();
});
function setAllVisible(checked) {
    tableListEl.querySelectorAll('label:not(.hidden) input[type=checkbox]').forEach(cb => {
        cb.checked = checked;
        tableList[Number(cb.dataset.i)].checked = checked;
    });
    saveUnchecked();
    updateTableCount();
}
document.getElementById('tables-all').addEventListener('click', () => setAllVisible(true));
document.getElementById('tables-none').addEventListener('click', () => setAllVisible(false));
document.getElementById('tables-refresh').addEventListener('click', () => loadTables());
tableFilterEl.addEventListener('input', () => renderTables(tableList, ''));
// ==================== SETTINGS ====================
document.getElementById('btn-settings').addEventListener('click', () => {
    viewSettings.classList.toggle('hidden');
});

document.getElementById('btn-close-settings').addEventListener('click', () => {
    viewSettings.classList.add('hidden');
});

document.getElementById('btn-browse-mdbtools').addEventListener('click', () => {
    ipcRenderer.send('browse-folder', 'mdbtools');
});

document.getElementById('btn-browse-mappings').addEventListener('click', () => {
    ipcRenderer.send('browse-folder', 'mappings');
});

ipcRenderer.on('browse-folder', (event, data) => {
    if (data.key === 'mdbtools' && data.path) {
        document.getElementById('setting-mdbtools-path').value = data.path;
    } else if (data.key === 'mappings' && data.path) {
        document.getElementById('setting-mappings-path').value = data.path;
    }
});

document.getElementById('btn-save-settings').addEventListener('click', () => {
    const settings = {
        mdbtoolsPath: document.getElementById('setting-mdbtools-path').value,
        mappingsPath: document.getElementById('setting-mappings-path').value,
        batchSize: parseInt(document.getElementById('setting-batch-size').value) || 100
    };
    ipcRenderer.send('save-settings', settings);
    logMessage('Settings saved', 'success');
    viewSettings.classList.add('hidden');
});

function loadSettings() {
    ipcRenderer.send('get-settings');
}

ipcRenderer.on('get-settings', (event, settings) => {
    if (settings) {
        document.getElementById('setting-mdbtools-path').value = settings.mdbtoolsPath || '';
        document.getElementById('setting-mappings-path').value = settings.mappingsPath || '';
        document.getElementById('setting-batch-size').value = settings.batchSize || 100;
    }
});

// ==================== LOG HELPER ====================
function logMessage(message, type = 'info') {
    const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    let color = 'text-blue-600';
    let icon = 'info-circle';

    switch (type) {
        case 'error': color = 'text-red-600'; icon = 'times-circle'; break;
        case 'success': color = 'text-green-600'; icon = 'check-circle'; break;
        case 'warning': color = 'text-yellow-600'; icon = 'exclamation-triangle'; break;
    }

    const entry = `<div class="mb-1 ${color}">
        <span class="text-gray-400 text-xs">[${timestamp}]</span>
        <i class="fas fa-${icon} mx-1 text-xs"></i>${message}
    </div>`;

    summaryText.innerHTML = entry + summaryText.innerHTML;
}
