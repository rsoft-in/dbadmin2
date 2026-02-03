const { app, BrowserWindow, ipcMain } = require('electron');
const { dialog } = require('electron');
const fs = require('fs-extra');
const mysql = require('mysql2/promise');
const { DBFFile } = require('dbffile');
const os = require('node:os');
const path = require('path');
const { sql } = require('@el3um4s/mdbtools');

const seperator = os.platform() == 'win32' ? "\\" : "/";

const createWindow = () => {
    const win = new BrowserWindow({
        width: 1000,
        height: 800,
        frame: true,
        autoHideMenuBar: true,
        webPreferences: {
            contextIsolation: false,
            nodeIntegration: true,
        },
    })

    win.loadFile('index.html')
}

app.whenReady().then(() => {
    createWindow()
    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
})

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
})

// File dialog - FIXED: Folder for MD, File for Kaever
ipcMain.on('file-dialog', (event, args) => {
    let type = args['type'];
    let properties = ['openFile']; // Default for Kaever
    let filters = [];
    let message = '';
    let buttonLabel = 'Select';
    
    if (type == 'md') {
        // For MD: open folder (directory containing DBF files)
        properties = ['openDirectory'];
        filters = [{ name: 'DBF Folder', extensions: ['*'] }];
        message = 'Select the FOLDER containing .dbf files';
        buttonLabel = 'Select Folder';
    } else if (type == 'kaever') {
        // For Kaever: open single Access file
        properties = ['openFile'];
        filters = [{ name: 'Access Database', extensions: ['accdb', 'mdb'] }];
        message = 'Select your Access database file (.accdb or .mdb)';
        buttonLabel = 'Select File';
    }
    
    dialog.showOpenDialog({
        properties: properties,
        filters: filters.length > 0 ? filters : undefined,
        message: message,
        buttonLabel: buttonLabel
    }).then(result => {
        if (!result.canceled) {
            let file_path = result.filePaths[0];
            
            // For MD: we expect a folder
            if (type == 'md') {
                // Check if it's actually a folder (not a file)
                try {
                    const stats = fs.statSync(file_path);
                    if (stats.isFile()) {
                        // User selected a file instead of folder - get parent directory
                        let afile = file_path.split(seperator);
                        file_path = afile.slice(0, afile.length - 1).join(seperator);
                        event.reply('file-dialog', { 
                            path: file_path, 
                            warning: 'Selected file\'s parent directory (MD requires folder)' 
                        });
                    } else {
                        // It's a folder - good!
                        event.reply('file-dialog', { path: file_path });
                    }
                } catch (err) {
                    event.reply('file-dialog', { path: file_path });
                }
            } else {
                // For Kaever: direct file path
                event.reply('file-dialog', { path: file_path });
            }
        }
    }).catch(err => {
        console.log(err);
        event.reply('file-dialog', { error: err.message });
    });
});

// Main import function
ipcMain.on('connect-db', async (event, args) => {
    try {
        var filePath = args['sourcedb'];
        var dbType = args['sourcetype'];
        
        switch (dbType) {
            case "md":
                await handleMDImport(event, args, filePath);
                break;
            case "kaever":
                await handleKaeverImport(event, args, filePath);
                break;
            default:
                event.reply('connect-db', JSON.stringify({
                    type: 'error',
                    msg: `Unsupported database type: ${dbType}`
                }));
        }
        
    } catch (error) {
        event.reply('connect-db', JSON.stringify({
            type: 'error',
            msg: `Fatal error: ${error.message}`
        }));
    }
});

// ==================== MD IMPORT (FOLDER) ====================
async function handleMDImport(event, args, folderPath) {
    let connection;
    
    try {
        // Validate it's a folder
        const stats = fs.statSync(folderPath);
        if (!stats.isDirectory()) {
            throw new Error(`MD import requires a FOLDER, not a file: ${folderPath}`);
        }

        // 1. Create MySQL connection
        connection = await mysql.createConnection({
            host: args['server'],
            user: args['user'],
            password: args['pwd'],
            database: args['destdb']
        });

        event.reply('connect-db', JSON.stringify({
            type: 'info',
            msg: 'Connected to MySQL for MD import'
        }));

        // 2. Load MD mapping configuration
        let rawData = fs.readFileSync(`res${seperator}md3.json`);
        let dbMap = JSON.parse(rawData);
        
        // Check directory for DBF files
        let files = fs.readdirSync(folderPath);
        let dbfFiles = files.filter(f => f.toLowerCase().endsWith('.dbf') || f.toLowerCase().endsWith('.dbc'));
        
        if (dbfFiles.length === 0) {
            throw new Error(`No .dbf files found in folder: ${folderPath}`);
        }

        event.reply('connect-db', JSON.stringify({
            type: 'info',
            msg: `Found ${dbfFiles.length} DBF files in folder`
        }));

        // 3. Process each table mapping
        for (let i = 0; i < dbMap.length; i++) {
            const db = dbMap[i];
            if (!db['enabled']) continue;

            let rowsIns = 0;
            let rowsFailed = 0;

            // Find the DBF file (case insensitive)
            let srcFile = files.find(f => 
                f.toLowerCase() === db['source_tb'].toLowerCase() + '.dbf' ||
                f.toLowerCase() === db['source_tb'].toLowerCase() + '.dbc'
            );
            
            if (!srcFile) {
                event.reply('connect-db', JSON.stringify({
                    type: 'warning',
                    msg: `DBF file not found for table: ${db['source_tb']} (.dbf or .dbc)`
                }));
                continue;
            }

            event.reply('connect-db', JSON.stringify({
                type: 'info',
                msg: `Processing ${srcFile} → ${db['dest_tb']}`
            }));

            // Clear table if requested
            if (db['clear']) {
                try {
                    await connection.query(`DELETE FROM ${db['dest_tb']}`);
                    event.reply('connect-db', JSON.stringify({
                        type: 'info',
                        msg: `Cleared table: ${db['dest_tb']}`
                    }));
                } catch (delError) {
                    event.reply('connect-db', JSON.stringify({
                        type: 'error',
                        msg: `Error clearing ${db['dest_tb']}: ${delError.message}`
                    }));
                    continue;
                }
            }

            try {
                // 4. Read DBF file
                let dbf = await DBFFile.open(`${folderPath}${seperator}${srcFile}`);
                let rows = await dbf.readRecords();

                event.reply('connect-db', JSON.stringify({
                    type: 'info',
                    msg: `Found ${rows.length} records in ${srcFile}`
                }));

                // 5. Process each record
                for (let j = 0; j < rows.length; j++) {
                    const record = rows[j];
                    let values = [];
                    let sflds = db['source_flds'].split(',');

                    // Process each field
                    for (let y = 0; y < sflds.length; y++) {
                        const sourceField = sflds[y].toUpperCase().trim();
                        let value = '';

                        // Handle DEFAULT values
                        if (sourceField == 'DEF_DATE') {
                            value = new Date().toISOString().slice(0, 19).replace('T', ' ');
                        } else if (sourceField == 'DEF_STRING') {
                            value = "DEFAULT";
                        } else if (sourceField == 'DEF_EMPTY') {
                            value = "";
                        } else if (sourceField == 'DEF_USER') {
                            value = "super-admin";
                        } else if (sourceField.startsWith('DEF_VAL_')) {
                            value = sourceField.replace('DEF_VAL_', '');
                        } else if (sourceField == 'DEF_NULL') {
                            value = null;
                        } else {
                            // Actual field from DBF
                            if (sourceField.includes(';')) {
                                // Concatenation field (e.g., "FIELD1;TEXT")
                                let sf = sourceField.split(';');
                                if (record[sf[0]] && record[sf[0]] != "") {
                                    value = record[sf[0]] + sf[1];
                                } else {
                                    value = null;
                                }
                            } else {
                                value = record[sourceField] !== undefined ? record[sourceField] : null;
                            }
                        }

                        // Convert dates
                        if (value != null && typeof value === 'string' && value.includes(':')) {
                            const date = new Date(value);
                            if (!isNaN(date)) {
                                value = date.toISOString().slice(0, 19).replace('T', ' ');
                            }
                        }

                        values.push(value);
                    }

                    // Insert into MySQL
                    try {
                        let paramPlaceholder = values.map(() => '?').join(',');
                        let query = `INSERT INTO ${db['dest_tb']} (${db['dest_flds']}) VALUES(${paramPlaceholder})`;
                        
                        await connection.execute(query, values);
                        rowsIns++;
                    } catch (insertError) {
                        rowsFailed++;
                        // Don't spam errors for every row
                        if (rowsFailed <= 3) {
                            console.error(`Error inserting row ${j}:`, insertError.message);
                        }
                    }

                    // Report progress
                    if (j % 50 === 0 || j === rows.length - 1) {
                        const progress = Math.round(((j + 1) * 100) / rows.length);
                        event.reply('connect-db', JSON.stringify({
                            type: 'progress',
                            progress: progress,
                            currentTable: db['dest_tb'],
                            currentRecord: j + 1,
                            totalRecords: rows.length
                        }));
                    }
                }

                // Report table completion
                event.reply('connect-db', JSON.stringify({
                    type: 'table_complete',
                    source: srcFile,
                    dest: db['dest_tb'],
                    msg: `${rows.length} records, ${rowsIns} inserted, ${rowsFailed} failed`
                }));

            } catch (dbfError) {
                event.reply('connect-db', JSON.stringify({
                    type: 'error',
                    msg: `Error reading DBF file ${srcFile}: ${dbfError.message}`
                }));
            }
        }

        // Final completion
        await connection.end();
        event.reply('connect-db', JSON.stringify({
            type: 'complete',
            msg: '✅ MD import completed successfully!'
        }));

    } catch (error) {
        event.reply('connect-db', JSON.stringify({
            type: 'error',
            msg: `MD import failed: ${error.message}`
        }));
        if (connection) await connection.end();
    }
}

// ==================== KAEVER IMPORT (FILE) ====================
async function handleKaeverImport(event, args, filePath) {
    let connection;
    
    try {
        // Validate it's a file
        const stats = fs.statSync(filePath);
        if (!stats.isFile()) {
            throw new Error(`Kaever import requires a FILE, not a folder: ${filePath}`);
        }
        
        // Check file extension
        if (!filePath.toLowerCase().endsWith('.accdb') && !filePath.toLowerCase().endsWith('.mdb')) {
            throw new Error(`Kaever import requires .accdb or .mdb file: ${filePath}`);
        }

        // 1. Create MySQL connection
        connection = await mysql.createConnection({
            host: args['server'].includes('localhost') ? '127.0.0.1' : args['server'],
            user: args['user'],
            password: args['pwd'],
            database: args['destdb'],
            port: 3306,
            connectTimeout: 10000,
            charset: 'utf8mb4',
            // Prevent IPv6 issues
            localAddress: '127.0.0.1',
            // Additional options
            multipleStatements: false,
            enableKeepAlive: true,
            keepAliveInitialDelay: 10000
        });

        event.reply('connect-db', JSON.stringify({
            type: 'info',
            msg: 'Connected to MySQL for Kaever import'
        }));

        // 2. Load mapping configuration
        const windowPath = "D:\\mdbtools";
        let rawData = fs.readFileSync(`res${seperator}accdb.json`);
        let dbMap = JSON.parse(rawData);

        // 3. Process each table mapping
        for (let i = 0; i < dbMap.length; i++) {
            const mapping = dbMap[i];
            if (!mapping['enable']) continue;

            let rowsIns = 0;
            let rowsFailed = 0;

            event.reply('connect-db', JSON.stringify({
                type: 'info',
                msg: `Processing: ${mapping['source_tb']} → ${mapping['dest_tb']}`
            }));

            // Clear table if requested
            if (mapping['clear']) {
                try {
                    await connection.query(`DELETE FROM ${mapping['dest_tb']}`);
                    event.reply('connect-db', JSON.stringify({
                        type: 'info',
                        msg: `Cleared table: ${mapping['dest_tb']}`
                    }));
                } catch (delError) {
                    event.reply('connect-db', JSON.stringify({
                        type: 'error',
                        msg: `Error clearing ${mapping['dest_tb']}: ${delError.message}`
                    }));
                    continue;
                }
            }

            try {
                // 4. Read data from Access database
                const list = await sql({
                    database: filePath,
                    windowsPath: windowPath,
                    sql: mapping['source_qry']
                });

                event.reply('connect-db', JSON.stringify({
                    type: 'info',
                    msg: `Found ${list.length} records in ${mapping['source_tb']}`
                }));

                // 5. Process each record
                for (let k = 0; k < list.length; k++) {
                    const item = list[k];
                    let data = [];
                    
                    // Split mapping fields
                    let sourceFields = mapping['source_flds'].split(',');
                    let sourceFunc = mapping['source_func'].split(',');
                    let destFields = Array.isArray(mapping['dest_flds']) ? 
                                   mapping['dest_flds'] : 
                                   mapping['dest_flds'].split(',');

                    // 6. Process each field
                    for (let j = 0; j < sourceFields.length; j++) {
                        let fieldName = sourceFields[j].trim();
                        let func = sourceFunc[j] ? sourceFunc[j].trim() : '';
                        let value = '';

                        // Handle DEFAULT values
                        if (fieldName.startsWith('DEF_')) {
                            value = handleDefaultValue(fieldName, item, mapping['dest_tb']);
                        } else {
                            // Actual field from Access
                            value = item[fieldName] !== undefined ? item[fieldName] : '';
                            value = fixUmlaut(String(value));
                            
                            // Apply transformations
                            if (func && func !== '') {
                                value = applyFunction(value, func);
                            }
                            
                            // Fix date strings
                            value = fixDateString(value);
                        }

                        data.push(value);
                    }

                    // 7. Special handling for abrechnung table
                    if (mapping['dest_tb'] === 'abrechnung') {
                        data = handleAbrechnungFields(data, destFields, item);
                    }

                    // 8. Insert into MySQL
                    try {
                        const placeholders = Array(data.length).fill('?').join(',');
                        const insertQuery = `INSERT INTO ${mapping['dest_tb']} (${destFields.join(', ')}) VALUES (${placeholders})`;
                        
                        await connection.execute(insertQuery, data);
                        rowsIns++;
                    } catch (insertError) {
                        rowsFailed++;
                        if (rowsFailed <= 3) {
                            console.error(`Error inserting record ${k}:`, insertError.message);
                        }
                    }

                    // 9. Report progress
                    if (k % 20 === 0 || k === list.length - 1) {
                        const progress = Math.round(((k + 1) * 100) / list.length);
                        event.reply('connect-db', JSON.stringify({
                            type: 'progress',
                            progress: progress,
                            currentTable: mapping['dest_tb'],
                            currentRecord: k + 1,
                            totalRecords: list.length
                        }));
                    }
                }

                // 10. Report table completion
                event.reply('connect-db', JSON.stringify({
                    type: 'table_complete',
                    source: mapping['source_tb'],
                    dest: mapping['dest_tb'],
                    msg: `${list.length} records, ${rowsIns} inserted, ${rowsFailed} failed`
                }));

            } catch (queryError) {
                event.reply('connect-db', JSON.stringify({
                    type: 'error',
                    msg: `Error querying ${mapping['source_tb']}: ${queryError.message}`
                }));
            }
        }

        // 11. Final completion
        await connection.end();
        event.reply('connect-db', JSON.stringify({
            type: 'complete',
            msg: '✅ Kaever import completed successfully!'
        }));

    } catch (error) {
        event.reply('connect-db', JSON.stringify({
            type: 'error',
            msg: `Kaever import failed: ${error.message}`
        }));
        if (connection) await connection.end();
    }
}

// ==================== HELPER FUNCTIONS ====================
function handleDefaultValue(fieldName, item, destTable) {
    if (fieldName === 'DEF_DATE') {
        return new Date().toISOString().slice(0, 19).replace('T', ' ');
    } else if (fieldName === 'DEF_STRING') {
        return "DEFAULT";
    } else if (fieldName === 'DEF_EMPTY') {
        return "";
    } else if (fieldName === 'DEF_USER') {
        return "super-admin";
    } else if (fieldName === 'DEF_NULL') {
        return null;
    } else if (fieldName.startsWith('DEF_VAL_')) {
        let value = fieldName.replace('DEF_VAL_', '');
        
        // Special handling for REFNR
        if (value === 'REFNR' && destTable === 'abrechnung') {
            const persNr = item['PersNr'] || '';
            const year = item['AuswJahr'] || '';
            const month = item['AuswMonat'] || '';
            return `${String(persNr).padStart(7, '0')}${year}${String(month).padStart(2, '0')}`.substring(0, 15);
        }
        return value;
    }
    return "";
}

function applyFunction(value, func) {
    let funcParts = func.split(';');
    if (funcParts[0] === 'padl') {
        return String(value).padStart(parseInt(funcParts[2]), funcParts[1]);
    }
    return value;
}

function fixDateString(value) {
    if (value && typeof value === 'string' && value.includes(':')) {
        const date = new Date(value);
        if (!isNaN(date)) {
            return date.toISOString().slice(0, 19).replace('T', ' ');
        }
    }
    return value;
}

function fixUmlaut(text) {
    if (typeof text !== 'string') return text;
    let fixedText = text.replace(/Ã¤/g, 'ä');
    fixedText = fixedText.replace(/Ã¼/g, 'ü');
    fixedText = fixedText.replace(/Ã¶/g, 'ö');
    fixedText = fixedText.replace(/Ã„/g, 'Ä');
    fixedText = fixedText.replace(/Ãœ/g, 'Ü');
    fixedText = fixedText.replace(/Ã–/g, 'Ö');
    fixedText = fixedText.replace(/ÃŸ/g, 'ß');
    return fixedText;
}

function handleAbrechnungFields(data, destFields, item) {
    const persNr = item['PersNr'] || '';
    
    // Add transid if missing (from PersNr, first 6 chars)
    if (!destFields.includes('transid')) {
        const transidIndex = 2; // After refnr and refdate
        destFields.splice(transidIndex, 0, 'transid');
        data.splice(transidIndex, 0, String(persNr).padStart(6, '0').substring(0, 6));
    }
    
    // Add dta_nr if missing
    if (!destFields.includes('dta_nr')) {
        const dtaNrIndex = destFields.indexOf('modified') !== -1 ? 
                          destFields.indexOf('modified') : 
                          destFields.length;
        destFields.splice(dtaNrIndex, 0, 'dta_nr');
        data.splice(dtaNrIndex, 0, `DT${String(persNr).padStart(7, '0')}`);
    }
    
    return data;
}