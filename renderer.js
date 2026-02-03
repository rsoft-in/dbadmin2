const { ipcRenderer } = require('electron');

// DOM Elements
const connectButton = document.getElementById('connect');
const accessDbInput = document.getElementById('source-db');
const selectButton = document.getElementById('select-file');
const summaryText = document.getElementById('summary-text');
const sourceType = document.getElementById('source-type');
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

// Get radio buttons for source type
const mdRadio = document.getElementById('source-type-md');
const kaeverRadio = document.getElementById('source-type');

// Initialize
if (kaeverRadio) kaeverRadio.checked = true;
updateInstructions();

// Update instructions when source type changes
if (mdRadio) mdRadio.addEventListener('change', updateInstructions);
if (kaeverRadio) kaeverRadio.addEventListener('change', updateInstructions);

// Update instructions based on selected type
function updateInstructions() {
    const isMD = mdRadio && mdRadio.checked;
    
    if (isMD) {
        if (selectButton) {
            selectButton.innerHTML = '<i class="fas fa-folder mr-2"></i>Select Folder';
        }
        if (accessDbInput) {
            accessDbInput.placeholder = 'Click Select to choose folder with .dbf files';
        }
    } else {
        if (selectButton) {
            selectButton.innerHTML = '<i class="fas fa-file mr-2"></i>Select File';
        }
        if (accessDbInput) {
            accessDbInput.placeholder = 'Click Select to choose Access file';
        }
    }
}

// Get selected source type
function getSourceType() {
    if (mdRadio && mdRadio.checked) return 'md';
    return 'kaever';
}

// Select file/folder button
selectButton.addEventListener('click', function (event) {
    let data = { type: getSourceType() };
    ipcRenderer.send('file-dialog', data);
});

// Handle file dialog response
ipcRenderer.on('file-dialog', function (event, response) {
    if (response && response.error) {
        logMessage(`Error: ${response.error}`, 'error');
        return;
    }
    
    if (response && response.path) {
        accessDbInput.value = response.path;
        
        if (response.warning) {
            logMessage(`${response.warning}: ${response.path}`, 'warning');
        } else {
            const sourceType = getSourceType();
            if (sourceType === 'md') {
                logMessage(`Selected folder: ${response.path}`, 'success');
            } else {
                logMessage(`Selected file: ${response.path}`, 'success');
            }
        }
    } else if (typeof response === 'string') {
        // Old format
        accessDbInput.value = response;
        logMessage(`Selected: ${response}`, 'info');
    }
});

// Connect/Import button
connectButton.addEventListener('click', () => {
    if (sourceDb.value == '') {
        alert('Select a source database!');
        return;
    }
    if (serverName.value == '' || serverUsername.value == '' || serverPassword.value == '' || serverDbName.value == '') {
        alert('Destination Database parameters cannot be empty');
        return;
    }
    
    // Disable button during import
    connectButton.disabled = true;
    connectButton.innerHTML = '<i class="fas fa-spinner fa-spin mr-2"></i>Importing...';
    
    // Clear previous log
    summaryText.innerHTML = "";
    
    // Reset progress
    if (progressBar) progressBar.style.width = "0%";
    if (progressText) progressText.textContent = "0%";
    if (statusText) statusText.textContent = "Starting import...";
    if (currentRecord) currentRecord.textContent = "0";
    if (totalRecords) totalRecords.textContent = "0";
    
    let data = {
        sourcetype: getSourceType(),
        sourcedb: sourceDb.value,
        server: serverName.value,
        user: serverUsername.value,
        pwd: serverPassword.value,
        destdb: serverDbName.value
    };
    
    logMessage(`Starting ${getSourceType().toUpperCase()} import...`, 'info');
    ipcRenderer.send('connect-db', data);
});

// Handle import responses
ipcRenderer.on('connect-db', function (event, msg) {
    // Handle old format messages
    if (msg.indexOf('CRITICAL') >= 0) {
        alert(msg.replace('CRITICAL:', ''));
        enableImportButton();
        return;
    }
    
    if (msg.indexOf('ERROR') >= 0) {
        logMessage(msg.replace('ERROR:', ''), 'error');
        enableImportButton();
        return;
    }
    
    if (msg.indexOf('source') >= 0) {
        try {
            let map = JSON.parse(msg);
            logMessage(`${map['source']} => ${map['dest']}: ${map['msg']}`);
        } catch (e) {
            logMessage(msg);
        }
        return;
    }
    
    if (msg.indexOf('progress') >= 0) {
        try {
            let pg = JSON.parse(msg);
            if (progressBar) progressBar.style.width = pg['progress'] + '%';
            if (progressText) progressText.textContent = pg['progress'] + '%';
        } catch (e) {
            // Old progress format
            let progressMatch = msg.match(/"progress":\s*"(\d+)"/);
            if (progressMatch && progressBar) {
                progressBar.style.width = progressMatch[1] + '%';
                if (progressText) progressText.textContent = progressMatch[1] + '%';
            }
        }
        return;
    }
    
    if (msg === 'COMPLETED') {
        logMessage('✅ Import completed successfully!', 'success');
        enableImportButton();
        if (progressBar) progressBar.style.width = '100%';
        if (progressText) progressText.textContent = '100%';
        if (statusText) statusText.textContent = 'Import completed';
        return;
    }
    
    // Try to parse as new JSON format
    try {
        const data = JSON.parse(msg);
        handleNewFormatResponse(data);
    } catch (e) {
        // If not JSON, display as plain text
        if (msg.trim() !== '') {
            logMessage(msg);
        }
    }
});

// Handle new JSON format responses
function handleNewFormatResponse(data) {
    switch(data.type) {
        case 'info':
            logMessage(data.msg, 'info');
            break;
            
        case 'warning':
            logMessage(`⚠️ ${data.msg}`, 'warning');
            break;
            
        case 'error':
            logMessage(`❌ ERROR: ${data.msg}`, 'error');
            enableImportButton();
            break;
            
        case 'progress':
            if (progressBar) progressBar.style.width = data.progress + '%';
            if (progressText) progressText.textContent = data.progress + '%';
            if (statusText) statusText.textContent = `Processing ${data.currentTable || ''}`;
            if (currentRecord) currentRecord.textContent = data.currentRecord || '0';
            if (totalRecords) totalRecords.textContent = data.totalRecords || '0';
            break;
            
        case 'table_complete':
            const icon = data.msg && data.msg.includes('failed') && !data.msg.includes('0 failed') ? '⚠️' : '✅';
            logMessage(`${icon} ${data.source || ''} → ${data.dest || ''}: ${data.msg || ''}`, 'success');
            break;
            
        case 'complete':
            logMessage(`🎉 ${data.msg || 'Import completed!'}`, 'success');
            enableImportButton();
            if (progressBar) progressBar.style.width = '100%';
            if (progressText) progressText.textContent = '100%';
            if (statusText) statusText.textContent = 'Import completed';
            break;
            
        default:
            logMessage(JSON.stringify(data));
    }
}

// Helper function to log messages
function logMessage(message, type = 'info') {
    const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    let icon = 'ℹ️';
    let color = 'text-blue-600';
    
    switch(type) {
        case 'error':
            icon = '❌';
            color = 'text-red-600';
            break;
        case 'success':
            icon = '✅';
            color = 'text-green-600';
            break;
        case 'warning':
            icon = '⚠️';
            color = 'text-yellow-600';
            break;
    }
    
    const logEntry = `<div class="mb-1 ${color}">
        <span class="text-gray-500 text-xs">[${timestamp}]</span>
        <span class="mx-1">${icon}</span>
        ${message}
    </div>`;
    
    summaryText.innerHTML = logEntry + summaryText.innerHTML;
    
    // Auto-scroll to top
    summaryText.scrollTop = 0;
}

// Enable import button after completion
function enableImportButton() {
    connectButton.disabled = false;
    connectButton.innerHTML = '<i class="fas fa-play-circle mr-2"></i>Import';
}

// Also listen for minimize and exit if buttons exist
document.addEventListener('DOMContentLoaded', function() {
    const minimizeButton = document.getElementById('minimize');
    const exitButton = document.getElementById('exit');
    
    if (minimizeButton) {
        minimizeButton.addEventListener('click', () => {
            ipcRenderer.send('minimize-app', null);
        });
    }
    
    if (exitButton) {
        exitButton.addEventListener('click', () => {
            ipcRenderer.send('exit-app', null);
        });
    }
});