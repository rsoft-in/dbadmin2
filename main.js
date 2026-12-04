const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const fs = require('fs-extra');
const mysql = require('mysql2/promise');
const { DBFFile } = require('dbffile');
const os = require('node:os');
const path = require('path');

const SEP = os.platform() === 'win32' ? '\\' : '/';
const SETTINGS_FILE = path.join(__dirname, 'settings.json');
const DEFAULT_MAPPINGS_DIR = path.join(__dirname, 'mappings');

// ==================== APP WINDOW ====================
const createWindow = () => {
    const win = new BrowserWindow({
        width: 1050,
        height: 820,
        frame: true,
        autoHideMenuBar: true,
        icon: path.join(__dirname, 'res', 'db.png'),
        webPreferences: {
            contextIsolation: false,
            nodeIntegration: true,
        },
    });
    win.loadFile('index.html');
};

app.whenReady().then(() => {
    createWindow();
    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});

// ==================== SETTINGS ====================
function getSettings() {
    try {
        if (fs.existsSync(SETTINGS_FILE)) {
            return JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8'));
        }
    } catch (e) { }
    return { mdbtoolsPath: '', mappingsPath: '', batchSize: 100 };
}

function getMappingsDir() {
    const settings = getSettings();
    return settings.mappingsPath || DEFAULT_MAPPINGS_DIR;
}

ipcMain.on('get-settings', (event) => {
    event.reply('get-settings', getSettings());
});

ipcMain.on('save-settings', (event, settings) => {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf-8');
    event.reply('save-settings', { success: true });
});

// ==================== MAPPINGS ====================
function getMappingPath(filename) {
    const dir = getMappingsDir();
    return path.join(dir, filename);
}

// ==================== BROWSE FOLDER ====================
ipcMain.on('browse-folder', (event, key) => {
    dialog.showOpenDialog({
        properties: ['openDirectory'],
        buttonLabel: 'Select Folder'
    }).then(result => {
        if (!result.canceled && result.filePaths[0]) {
            event.reply('browse-folder', { key, path: result.filePaths[0] });
        }
    });
});

// ==================== FILE DIALOG ====================
ipcMain.on('file-dialog', (event, args) => {
    const type = args.type;
    let options = {};

    if (type === 'md') {
        options = {
            properties: ['openDirectory'],
            buttonLabel: 'Select Folder',
            title: 'Select folder containing .dbf files'
        };
    } else {
        options = {
            properties: ['openFile'],
            filters: [{ name: 'Access Database', extensions: ['accdb', 'mdb'] }],
            buttonLabel: 'Select File',
            title: 'Select Access database file'
        };
    }

    dialog.showOpenDialog(options).then(result => {
        if (!result.canceled && result.filePaths[0]) {
            event.reply('file-dialog', { path: result.filePaths[0] });
        }
    }).catch(err => {
        event.reply('file-dialog', { error: err.message });
    });
});

// ==================== TABLE LIST ====================
/**
 * Destination tables that can be imported from the selected source: enabled mapping entries
 * whose source exists (DBF file, yearly {YY} files, custom imports with their DBF, Access tables).
 * Reply: { tables: [{ dest, sources: [{ name, records }], records }], error }
 */
const CUSTOM_SOURCES = { _mdconfig_combined: ['t_subadressen'], _milchabbr_lines: ['t_milchabbr'] };
ipcMain.on('list-tables', async (event, args) => {
    try {
        const mappingPath = getMappingPath(args.mapping);
        if (!fs.existsSync(mappingPath)) throw new Error(`Mapping file not found: ${args.mapping}`);
        const rawMapping = JSON.parse(fs.readFileSync(mappingPath, 'utf-8'));
        const tableMap = (Array.isArray(rawMapping) ? rawMapping : (rawMapping.tables || [])).filter(t => t.enabled || t.enable);
        const groups = new Map();
        const add = (dest, name, records) => {
            if (!groups.has(dest)) groups.set(dest, { dest, sources: [], records: 0 });
            const g = groups.get(dest);
            g.sources.push({ name, records });
            if (typeof records === 'number') g.records += records;
        };
        if (args.sourcetype === 'md') {
            if (!fs.existsSync(args.sourcedb) || !fs.statSync(args.sourcedb).isDirectory()) throw new Error('Select a folder with .dbf files');
            const files = fs.readdirSync(args.sourcedb);
            const find = tb => files.find(f => f.toLowerCase() === (tb + '.dbf').toLowerCase());
            const count = async f => {
                try { return (await DBFFile.open(path.join(args.sourcedb, f), { readMode: 'loose' })).recordCount; }
                catch (e) { return null; }
            };
            for (const db of tableMap) {
                let found = [];
                if (db.custom) {
                    const req = CUSTOM_SOURCES[db.source_tb] || [];
                    if (req.length && req.every(tb => find(tb))) found = req.map(tb => find(tb));
                } else if (db.source_tb && db.source_tb.includes('{YY}')) {
                    found = matchYearFiles(db, files).map(yy => find(db.source_tb.replace('{YY}', yy))).filter(Boolean);
                } else if (db.source_tb && find(db.source_tb)) {
                    found = [find(db.source_tb)];
                }
                for (const f of found) add(db.dest_tb, f, await count(f));
            }
        } else {
            const settings = getSettings();
            if (!settings.mdbtoolsPath) throw new Error('MDB Tools path not configured. Go to Settings and set it.');
            const { tables } = require('@el3um4s/mdbtools');
            const names = (await tables({ database: args.sourcedb, windowsPath: settings.mdbtoolsPath })).map(t => String(t).trim().toLowerCase());
            for (const db of tableMap) {
                if (db.source_tb && names.includes(String(db.source_tb).toLowerCase())) add(db.dest_tb, db.source_tb, null);
            }
        }
        event.reply('list-tables', { tables: [...groups.values()], error: '' });
    } catch (e) {
        event.reply('list-tables', { tables: [], error: e.message });
    }
});
// ==================== MAIN IMPORT ====================
ipcMain.on('connect-db', async (event, args) => {
    try {
        const mappingPath = getMappingPath(args.mapping);

        if (!fs.existsSync(mappingPath)) {
            sendMsg(event, 'error', `Mapping file not found: ${args.mapping}`);
            return;
        }

        const rawMapping = JSON.parse(fs.readFileSync(mappingPath, 'utf-8'));
        let tableMap = Array.isArray(rawMapping) ? rawMapping : (rawMapping.tables || []);
        // Optional selection from the table list (destination table names)
        if (Array.isArray(args.tables)) {
            const selected = new Set(args.tables);
            tableMap = tableMap.filter(t => selected.has(t.dest_tb));
            if (tableMap.length === 0) {
                sendMsg(event, 'error', 'No tables selected');
                return;
            }
            sendMsg(event, 'info', `Selected tables: ${args.tables.join(', ')}`);
        }
        switch (args.sourcetype) {
            case 'md':
                await handleDBFImport(event, args, tableMap);
                break;
            case 'kaever':
                await handleAccessImport(event, args, tableMap);
                break;
            default:
                sendMsg(event, 'error', `Unsupported source type: ${args.sourcetype}`);
        }
    } catch (error) {
        sendMsg(event, 'error', `Fatal error: ${error.message}`);
    }
});

// ==================== DBF (VFP) IMPORT ====================
async function handleDBFImport(event, args, tableMap) {
    let connection;
    try {
        const folderPath = args.sourcedb;
        const stats = fs.statSync(folderPath);
        if (!stats.isDirectory()) {
            throw new Error(`VFP import requires a FOLDER: ${folderPath}`);
        }

        connection = await mysql.createConnection({
            host: args.server,
            user: args.user,
            password: args.pwd,
            database: args.destdb
        });

        sendMsg(event, 'info', `Connected to MySQL: ${args.destdb}`);
        await connection.query('SET FOREIGN_KEY_CHECKS=0');

        const files = fs.readdirSync(folderPath);
        const dbfFiles = files.filter(f => f.toLowerCase().endsWith('.dbf'));
        sendMsg(event, 'info', `Found ${dbfFiles.length} DBF files in source folder`);

        const enabledTables = expandYearPatterns(
            tableMap.filter(t => t.enabled || t.enable), files, event
        );
        let tablesDone = 0;
        // Row keys already imported per yearly group (for dedup_across_years)
        const groupSeen = new Map();
        // Tables whose clearing entry had no source file
        const pendingClear = new Set();

        for (const db of enabledTables) {
            // Handle custom combined imports
            if (db.custom) {
                await handleCustomImport(event, connection, folderPath, files, db);
                tablesDone++;
                continue;
            }

            const srcFile = files.find(f =>
                f.toLowerCase() === (db.source_tb + '.dbf').toLowerCase()
            );

            if (!srcFile) {
                sendMsg(event, 'warning', `DBF not found: ${db.source_tb}.dbf - skipping`);
                // Several sources can feed one table (e.g. zuschlag). If the entry that should
                // clear it is missing, clear before the next entry that writes to the same table.
                if (db.clear) pendingClear.add(db.dest_tb);
                continue;
            }

            sendMsg(event, 'info', `Processing: ${srcFile} → ${db.dest_tb}`);

            if (db.clear || pendingClear.has(db.dest_tb)) {
                await connection.query(`DELETE FROM \`${db.dest_tb}\``);
                pendingClear.delete(db.dest_tb);
            }

            if (db.lookups) {
                await loadLookups(connection, db);
            }

            try {
                // loose: skip field types dbffile cannot read (e.g. General/picture 'G')
                const dbf = await DBFFile.open(path.join(folderPath, srcFile), { readMode: 'loose' });
                const rows = await dbf.readRecords();
                let rowsIns = 0, rowsFailed = 0, rowsSkipped = 0, rowsOutside = 0;
                const errorSamples = [];

                // Rows identical to one from an earlier yearly file of the same group are skipped.
                // Duplicates inside the same file are kept, because VFP reads them too.
                const dedup = db.dedup_across_years && db._group;
                const priorKeys = dedup ? (groupSeen.get(db._group) || new Set()) : null;
                const fileKeys = dedup ? new Set() : null;
                const keyIdx = dedup ? dedupKeyIndexes(db) : null;

                // year_window: keep only rows dated inside the yearly file's own period
                // (VFP reads one yearly file per billing period, so rows outside it are never used).
                const win = db.year_window && db._yy !== undefined ? yearWindow(db) : null;

                for (let j = 0; j < rows.length; j++) {
                    const record = rows[j];
                    if (win) {
                        const d = getFieldCaseInsensitive(record, win.field);
                        const t = d instanceof Date ? d.getTime() : NaN;
                        if (isNaN(t) || t < win.from || t >= win.to) {
                            rowsOutside++;
                            continue;
                        }
                    }
                    const values = buildValues(db, record, j);

                    if (dedup) {
                        const key = JSON.stringify(keyIdx.map(i => values[i]));
                        if (priorKeys.has(key)) {
                            rowsSkipped++;
                            continue;
                        }
                        fileKeys.add(key);
                    }

                    try {
                        const placeholders = values.map(() => '?').join(',');
                        const destFlds = quoteFields(db.dest_flds);
                        // on_duplicate "update": a row with an existing key overwrites it
                        // (later yearly file wins, as VFP reads the file of the billing year).
                        // Default: keep the first row (INSERT IGNORE).
                        const sql = db.on_duplicate === 'update'
                            ? `INSERT INTO \`${db.dest_tb}\` (${destFlds}) VALUES(${placeholders}) ON DUPLICATE KEY UPDATE ` +
                              destFlds.split(',').map(f => `${f.trim()}=VALUES(${f.trim()})`).join(',')
                            : `INSERT IGNORE INTO \`${db.dest_tb}\` (${destFlds}) VALUES(${placeholders})`;
                        await connection.execute(sql, values);
                        rowsIns++;
                    } catch (e) {
                        rowsFailed++;
                        if (errorSamples.length < 5) errorSamples.push(`row ${j + 1}: ${e.message}`);
                    }

                    if (j % 50 === 0 || j === rows.length - 1) {
                        sendProgress(event, Math.round(((j + 1) * 100) / rows.length), db.dest_tb, j + 1, rows.length);
                    }
                }

                if (dedup) {
                    for (const k of fileKeys) priorKeys.add(k);
                    groupSeen.set(db._group, priorKeys);
                }

                tablesDone++;
                sendMsg(event, 'table_complete', '', srcFile, db.dest_tb,
                    `${rows.length} records, ${rowsIns} inserted, ${rowsFailed} failed` +
                    (rowsSkipped ? `, ${rowsSkipped} skipped (already imported from earlier year)` : '') +
                    (rowsOutside ? `, ${rowsOutside} skipped (dated outside this file's year)` : ''));
                for (const msg of errorSamples) {
                    sendMsg(event, 'warning', `${srcFile} → ${db.dest_tb}: ${msg}`);
                }
            } catch (dbfErr) {
                sendMsg(event, 'error', `Error reading ${srcFile}: ${dbfErr.message}`);
            }
        }

        await connection.query('SET FOREIGN_KEY_CHECKS=1');
        await connection.end();
        sendMsg(event, 'complete', `Import completed! ${tablesDone} tables processed.`);
    } catch (error) {
        sendMsg(event, 'error', `DBF import failed: ${error.message}`);
        if (connection) await connection.end().catch(() => {});
    }
}

// ==================== ACCESS IMPORT ====================
async function handleAccessImport(event, args, tableMap) {
    let connection;
    try {
        const filePath = args.sourcedb;
        const stats = fs.statSync(filePath);
        if (!stats.isFile()) {
            throw new Error(`Access import requires a FILE: ${filePath}`);
        }

        const settings = getSettings();
        const mdbtoolsPath = settings.mdbtoolsPath;
        if (!mdbtoolsPath) {
            throw new Error('MDB Tools path not configured. Go to Settings and set it.');
        }

        // Load mdbtools dynamically
        const { sql } = require('@el3um4s/mdbtools');

        connection = await mysql.createConnection({
            host: args.server.includes('localhost') ? '127.0.0.1' : args.server,
            user: args.user,
            password: args.pwd,
            database: args.destdb,
            charset: 'utf8mb4'
        });

        sendMsg(event, 'info', `Connected to MySQL: ${args.destdb}`);

        const enabledTables = tableMap.filter(t => t.enabled || t.enable);
        let tablesDone = 0;

        for (const mapping of enabledTables) {
            sendMsg(event, 'info', `Processing: ${mapping.source_tb} → ${mapping.dest_tb}`);

            if (mapping.clear) {
                await connection.query(`DELETE FROM \`${mapping.dest_tb}\``);
            }

            try {
                const list = await sql({
                    database: filePath,
                    windowsPath: mdbtoolsPath,
                    sql: mapping.source_qry
                });

                let rowsIns = 0, rowsFailed = 0;

                for (let k = 0; k < list.length; k++) {
                    const item = list[k];
                    const values = buildAccessValues(mapping, item);

                    try {
                        const destFlds = quoteFields(mapping.dest_flds);
                        const placeholders = values.map(() => '?').join(',');
                        await connection.execute(
                            `INSERT INTO \`${mapping.dest_tb}\` (${destFlds}) VALUES(${placeholders})`,
                            values
                        );
                        rowsIns++;
                    } catch (e) {
                        rowsFailed++;
                    }

                    if (k % 20 === 0 || k === list.length - 1) {
                        sendProgress(event, Math.round(((k + 1) * 100) / list.length), mapping.dest_tb, k + 1, list.length);
                    }
                }

                tablesDone++;
                sendMsg(event, 'table_complete', '', mapping.source_tb, mapping.dest_tb,
                    `${list.length} records, ${rowsIns} inserted, ${rowsFailed} failed`);
            } catch (queryErr) {
                sendMsg(event, 'error', `Error querying ${mapping.source_tb}: ${queryErr.message}`);
            }
        }

        await connection.end();
        sendMsg(event, 'complete', `Import completed! ${tablesDone} tables processed.`);
    } catch (error) {
        sendMsg(event, 'error', `Access import failed: ${error.message}`);
        if (connection) await connection.end().catch(() => {});
    }
}

// ==================== VALUE BUILDERS ====================
function buildValues(db, record, recIndex = 0) {
    const sflds = (db.source_flds || '').split(',');
    const values = [];

    for (const rawField of sflds) {
        const sourceField = rawField.toUpperCase().trim();
        let value = '';

        if (sourceField === 'DEF_DATE') {
            value = new Date().toISOString().slice(0, 19).replace('T', ' ');
        } else if (sourceField === 'DEF_STRING') {
            value = 'DEFAULT';
        } else if (sourceField === 'DEF_EMPTY') {
            value = '';
        } else if (sourceField === 'DEF_USER') {
            value = 'admin';
        } else if (sourceField.startsWith('DEF_VAL_')) {
            value = sourceField.replace('DEF_VAL_', '');
        } else if (sourceField === 'RECNO') {
            // position of the record in the DBF (VFP physical order, e.g. SEEK + SKIP order of samples)
            value = recIndex + 1;
        } else if (sourceField === 'DEF_NULL') {
            value = null;
        } else if (sourceField === 'MONTHS') {
            // VFP month flags M01..M12 → allmonths string "m01m05..." (format of VFP ALLMONTHS)
            value = '';
            for (let m = 1; m <= 12; m++) {
                const mm = String(m).padStart(2, '0');
                if (getFieldCaseInsensitive(record, 'M' + mm) === true) value += 'm' + mm;
            }
        } else if (sourceField.startsWith('LOOKUP_')) {
            value = resolveLookup(db, sourceField.slice(7), record);
        } else if (sourceField.startsWith('INT:')) {
            // VFP character field holding a number → integer (empty → 0)
            const raw = getFieldCaseInsensitive(record, sourceField.slice(4));
            const n = parseInt(String(raw ?? '').trim(), 10);
            value = isNaN(n) ? 0 : n;
        } else if (sourceField.startsWith('FIRST:')) {
            // first non-empty of several source fields: "FIRST:TRANSID|GENONR|GRUPPE"
            value = '';
            for (const f of sourceField.slice(6).split('|')) {
                const v = getFieldCaseInsensitive(record, f);
                if (v !== undefined && v !== null && String(v).trim() !== '') { value = String(v).trim(); break; }
            }
        } else if (sourceField.startsWith('BOOL:')) {
            // VFP logical; an unset logical (.NULL.) → 0
            value = getFieldCaseInsensitive(record, sourceField.slice(5)) ? 1 : 0;
        } else if (sourceField.startsWith('TRIM:')) {
            const raw = getFieldCaseInsensitive(record, sourceField.slice(5));
            value = raw === undefined || raw === null ? null : String(raw).trim();
        } else if (sourceField.includes(';')) {
            // Concatenation: "VONJAHR;-01-01"
            const parts = sourceField.split(';');
            let fieldVal = getFieldCaseInsensitive(record, parts[0]);
            if (fieldVal && String(fieldVal).trim() !== '' && String(fieldVal).trim() !== '0') {
                value = String(fieldVal).trim() + parts[1];
            } else {
                value = parts[1].includes('-01-01') ? '2000-01-01' : null;
            }
        } else {
            value = getFieldCaseInsensitive(record, sourceField);
            if (value === undefined) value = null;
        }

        // Convert date objects
        if (value instanceof Date) {
            value = value.toISOString().slice(0, 19).replace('T', ' ');
        }

        values.push(value);
    }

    return values;
}

function buildAccessValues(mapping, item) {
    const sourceFields = (mapping.source_flds || '').split(',');
    const sourceFuncs = (mapping.source_func || '').split(',');
    const values = [];

    for (let j = 0; j < sourceFields.length; j++) {
        const fieldName = sourceFields[j].trim();
        const func = sourceFuncs[j] ? sourceFuncs[j].trim() : '';
        let value = '';

        if (fieldName.startsWith('DEF_')) {
            if (fieldName === 'DEF_DATE') {
                value = new Date().toISOString().slice(0, 19).replace('T', ' ');
            } else if (fieldName === 'DEF_EMPTY') {
                value = '';
            } else if (fieldName === 'DEF_NULL') {
                value = null;
            } else if (fieldName === 'DEF_USER') {
                value = 'admin';
            } else if (fieldName.startsWith('DEF_VAL_')) {
                value = fieldName.replace('DEF_VAL_', '');
            } else {
                value = '';
            }
        } else {
            value = item[fieldName] !== undefined ? item[fieldName] : '';
            value = fixUmlaut(String(value));

            if (func) {
                const funcParts = func.split(';');
                if (funcParts[0] === 'padl') {
                    value = String(value).padStart(parseInt(funcParts[2]), funcParts[1]);
                }
            }

            // Fix date strings
            if (value && typeof value === 'string' && value.includes(':')) {
                const date = new Date(value);
                if (!isNaN(date)) {
                    value = date.toISOString().slice(0, 19).replace('T', ' ');
                }
            }
        }

        values.push(value);
    }

    return values;
}

// ==================== CUSTOM COMBINED IMPORTS ====================
async function handleCustomImport(event, connection, folderPath, files, db) {
    switch (db.source_tb) {
        case '_mdconfig_combined':
            await importMdconfig(event, connection, folderPath, files);
            break;
        case '_milchabbr_lines':
            await importMilchabbrLines(event, connection, folderPath, files, db);
            break;
        default:
            sendMsg(event, 'warning', `Unknown custom import: ${db.source_tb}`);
    }
}

/**
 * Combines t_subadressen + t_firmen → mdconfig
 * t_firmen: company address (firma, strasse, plz, ort, telefon)
 * t_subadressen: license/settings (cdkey, answerkey, ownerid, fettusage, protusage, abrechlabor, etc.)
 */
async function importMdconfig(event, connection, folderPath, files) {
    try {
        sendMsg(event, 'info', 'Processing: t_subadressen + t_firmen → mdconfig');
        await connection.query('DELETE FROM `mdconfig`');

        // Read t_subadressen (1 record)
        const subFile = files.find(f => f.toLowerCase() === 't_subadressen.dbf');
        if (!subFile) { sendMsg(event, 'warning', 't_subadressen.dbf not found - skipping mdconfig'); return; }
        const subDbf = await DBFFile.open(path.join(folderPath, subFile));
        const subRows = await subDbf.readRecords(1);
        if (subRows.length === 0) { sendMsg(event, 'warning', 't_subadressen is empty'); return; }
        const sub = subRows[0];

        // Read t_firmen (1 record)
        let firma = '', strasse = '', plz = '', ort = '', telefon = '', mobile = '', firmaMwst = 0, mwstNr = '';
        const firmenFile = files.find(f => f.toLowerCase() === 't_firmen.dbf');
        if (firmenFile) {
            const firmenDbf = await DBFFile.open(path.join(folderPath, firmenFile));
            const firmenRows = await firmenDbf.readRecords(1);
            if (firmenRows.length > 0) {
                const f = firmenRows[0];
                firma = (f.FIRMA || '').trim();
                strasse = (f.STRASSE || '').trim();
                plz = (f.PLZ || '').trim();
                ort = (f.ORT || '').trim();
                telefon = (f.TELEFON || '').trim();
                firmaMwst = Number(f.MWST) || 0;          // Lieferung: gu_auszahl = betrag + MWSt (UpdateLieferungRechnung)
                mwstNr = (f.MWST_NR || '').trim();       // shown with 'Zeige Firma / Mwst'
            }
        }

        // Build appsettings JSON from t_subadressen fields
        const appsettings = {
            abrechlabor: sub.ABRECHLABO ?? 1,
            fettusage: sub.FETTUSAGE ?? 1,
            protusage: sub.PROTUSAGE ?? 1,
            uselabortb: sub.USELABORTB ? 1 : 0,
            language: (sub.LANGUAGE || 'German').trim(),
            country: (sub.SUB_LAND || 'CH').trim(),
            lastyear: (sub.LASTYEAR || '').trim(),
            tpmengernd: sub.TPMENGERND || 0,
            famenabled: sub.FAMENABLED ? 1 : 0,
            spzpreis: sub.SPZPREIS ? 1 : 0,
            preistempl: sub.PREISTEMPL ? 1 : 0,
            shwabbrtot: sub.SHWABBRTOT ? 1 : 0,
            coverleft: sub.COVERLEFT ? 1 : 0,
            usemalogo: sub.USEMALOGO ? 1 : 0,   // Milchabrechnung: print the logo (header_img = MALOGO)
            abbrline: sub.ABBRLINE ? 1 : 0,     // Milchabrechnung: "Zeige Firma / Mwst"
            mwst: firmaMwst,                    // t_firmen.mwst
            mwstnr: mwstNr                      // t_firmen.mwst_nr
        };

        const values = [
            (sub.CDKEY || '').trim(),
            (sub.ANSWERKEY || '').trim(),
            (sub.EXPIREDATE || '').trim(),
            (sub.MYOWNERID || '').trim(),
            null,   // userlimit
            (sub.MF_SYSTEM || '').trim(),
            null,   // versionlimit
            firma,
            strasse,
            plz,
            ort,
            telefon,
            mobile,
            (sub.SMTPEMAIL || '').trim(),
            null,   // milkyearstart
            null,   // milkyearend
            '',     // partners
            (sub.MALOGO || '').trim(),
            JSON.stringify(appsettings)
        ];

        await connection.execute(
            `INSERT INTO mdconfig (cdkey,answerkey,expiredate,ownerid,userlimit,versionsize,versionlimit,firma,strasse,plz,ort,telefon,mobile,email,milkyearstart,milkyearend,partners,header_img,appsettings) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            values
        );

        sendMsg(event, 'table_complete', '', 't_subadressen+t_firmen', 'mdconfig', '1 record inserted');
    } catch (e) {
        sendMsg(event, 'error', `mdconfig import failed: ${e.message}`);
    }
}

/**
 * VFP t_milchabbr (printed invoice lines) → milchabbr, one row per invoice (REFKUNU = refnr).
 * Lines are stored as JSON {grp, text, f:[F1..F8], bold} in the section columns, the same format
 * BillingEngine writes. The section follows the last block header line:
 *   grp 1 → preis_positionen, "Milch Abzüge" (grp 2) → zuschlag_positionen, Gehalt (grp 3) → gehalt_positionen,
 *   Qualität grp 4 → qualitaet_positionen, other grp 4 header (special labor) → labor_positionen,
 *   grp 4.1 → bamos_detail, Genereller (grp 5) → generell_positionen, Material / Auszahlung → material_positionen.
 * Only invoices present in nds_rechnung are imported (run after t_ndsrechnung_{YY}).
 * Amounts, menge and dates come from nds_rechnung; monats_lieferung from nds; footer from abr_text.
 */
async function importMilchabbrLines(event, connection, folderPath, files, db) {
    try {
        sendMsg(event, 'info', 'Processing: t_milchabbr → milchabbr (invoice lines)');
        const srcFile = files.find(f => f.toLowerCase() === 't_milchabbr.dbf');
        if (!srcFile) { sendMsg(event, 'warning', 't_milchabbr.dbf not found - skipping invoice lines'); return; }

        const [inv] = await connection.query(
            `SELECT nr.refnr, nr.transid, DATE_FORMAT(nr.tourdtbis, '%Y-%m-%d') AS bis, nr.mengekg, nr.gu_auszahl, nr.gu_betrag,
                    nr.gu_gehalt, IFNULL(nr.zuschlag1,0) + IFNULL(nr.zuschlag2,0) AS zuschlag, nr.labdeduct,
                    (SELECT t.kundennr FROM transponder t WHERE t.transid = nr.transid ORDER BY t.tr_vondate DESC LIMIT 1) AS kundennr,
                    (SELECT t.genonr FROM transponder t WHERE t.transid = nr.transid ORDER BY t.tr_vondate DESC LIMIT 1) AS genonr
             FROM nds_rechnung nr`);
        const byRef = new Map(inv.map(r => [String(r.refnr).trim(), r]));

        const [days] = await connection.query(
            `SELECT refnr, DAY(tourdtyear) AS tag, SUM(milchmenge) AS liter FROM nds
             WHERE refnr IS NOT NULL AND refnr <> '' AND milchmenge > 0 GROUP BY refnr, DAY(tourdtyear)`);
        const daily = new Map();
        for (const d of days) {
            const k = String(d.refnr).trim();
            if (!daily.has(k)) daily.set(k, {});
            daily.get(k)['tag_' + String(d.tag).padStart(2, '0')] = Math.round(Number(d.liter) * 10) / 10;
        }

        const dbf = await DBFFile.open(path.join(folderPath, srcFile), { readMode: 'loose' });
        const recs = await dbf.readRecords();   // deleted lines (VFP DELE) are skipped by dbffile
        const groups = new Map();
        for (const r of recs) {
            const ref = String(r.REFKUNU || '').trim();
            if (!byRef.has(ref)) continue;
            if (!groups.has(ref)) groups.set(ref, []);
            groups.get(ref).push(r);
        }

        if (db.clear) await connection.query('DELETE FROM `milchabbr`');
        else if (groups.size) {
            const refs = [...groups.keys()];
            for (let i = 0; i < refs.length; i += 500) {
                await connection.query('DELETE FROM `milchabbr` WHERE refnr IN (?)', [refs.slice(i, i + 500)]);
            }
        }

        const COLS = ['preis_positionen', 'zuschlag_positionen', 'gehalt_positionen', 'qualitaet_positionen',
            'bamos_detail', 'labor_positionen', 'generell_positionen', 'material_positionen'];
        const s = v => String(v ?? '').trim();
        let rows = [], inserted = 0;
        const flush = async () => {
            if (!rows.length) return;
            await connection.query(
                `INSERT INTO milchabbr (refnr, transid, kunden_nr, geno_nr, rechnungsdatum, gesamt_menge, gesamt_betrag, gu_betrag,
                  gu_gehalt, zuschlag_gesamt, abzug_gesamt, ${COLS.join(', ')}, monats_lieferung) VALUES ?`, [rows]);
            inserted += rows.length;
            rows = [];
        };
        for (const [ref, lines] of groups) {
            const sec = Object.fromEntries(COLS.map(c => [c, []]));
            let cur = 'preis_positionen';
            for (const l of lines) {
                const grp = Number(l.GRP);
                const text = s(l.DISPTEXT);
                const bold = !!l.ISBOLD;
                if (grp === 1) cur = 'preis_positionen';
                else if (bold && grp === 2) cur = 'zuschlag_positionen';
                else if (bold && grp === 3) cur = 'gehalt_positionen';
                else if (bold && grp === 4) cur = /^Qualit/i.test(text) ? 'qualitaet_positionen' : 'labor_positionen';
                else if (bold && Math.abs(grp - 4.1) < 0.001) cur = 'bamos_detail';
                else if (bold && grp === 5) cur = /^Generell/i.test(text) ? 'generell_positionen' : 'material_positionen';
                sec[cur].push({ grp, text, f: [l.F1, l.F2, l.F3, l.F4, l.F5, l.F6, l.F7, l.F8].map(s), bold });
            }
            const n = byRef.get(ref);
            rows.push([ref, n.transid, n.kundennr, n.genonr, n.bis, n.mengekg, n.gu_auszahl, n.gu_betrag, n.gu_gehalt,
                n.zuschlag, n.labdeduct, ...COLS.map(c => JSON.stringify(sec[c])),
                daily.has(ref) ? JSON.stringify(daily.get(ref)) : null]);
            if (rows.length >= 200) await flush();
        }
        await flush();

        // Footer text of the billing period (same lookup as BillingEngine)
        try {
            await connection.query(`UPDATE milchabbr m JOIN abr_text a ON a.von_datum <= m.rechnungsdatum AND a.bis_datum >= m.rechnungsdatum
                SET m.footer_text = a.footer_text WHERE m.footer_text IS NULL`);
        } catch (e) { /* abr_text missing: no footer */ }

        sendMsg(event, 'table_complete', '', 't_milchabbr', 'milchabbr',
            `${recs.length} lines, ${inserted} invoices inserted, ${byRef.size - inserted} invoices without VFP lines`);
    } catch (e) {
        sendMsg(event, 'error', `milchabbr lines import failed: ${e.message}`);
    }
}

// ==================== YEARLY TABLES ====================
/**
 * Expands mapping entries whose source_tb contains {YY} (e.g. "t_nds_{YY}") into one
 * entry per matching DBF in the source folder, sorted by year. New yearly files
 * (t_nds_27, ...) are picked up automatically.
 * Optional "year_from"/"year_to" (2-digit) limit the range.
 * Only the first file found inherits "clear"; the following files append.
 */
/** 2-digit years of the DBF files matching a {YY} source (year_from / year_to respected), sorted. */
function matchYearFiles(db, files) {
    const [prefix, suffix] = db.source_tb.split('{YY}');
    const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^${esc(prefix)}(\\d{2})${esc(suffix)}\\.dbf$`, 'i');
    const from = db.year_from !== undefined ? parseInt(db.year_from, 10) : -Infinity;
    const to = db.year_to !== undefined ? parseInt(db.year_to, 10) : Infinity;
    return files
        .map(f => { const mm = f.match(re); return mm ? mm[1] : null; })
        .filter(yy => yy !== null && parseInt(yy, 10) >= from && parseInt(yy, 10) <= to)
        .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
}
function expandYearPatterns(tables, files, event) {
    const result = [];
    tables.forEach((db, idx) => {
        if (db.custom || !db.source_tb || !db.source_tb.includes('{YY}')) {
            result.push(db);
            return;
        }
        const [prefix, suffix] = db.source_tb.split('{YY}');
        const years = matchYearFiles(db, files);
        if (years.length === 0) {
            sendMsg(event, 'warning', `No DBF found for ${db.source_tb} - skipping (${db.dest_tb} not cleared)`);
            return;
        }
        sendMsg(event, 'info', `${db.source_tb}: years ${years.join(', ')} → ${db.dest_tb}`);

        years.forEach((yy, i) => {
            result.push({
                ...db,
                source_tb: `${prefix}${yy}${suffix}`,
                clear: i === 0 ? !!db.clear : false,
                _group: `${idx}:${db.source_tb}`,
                _yy: parseInt(yy, 10)
            });
        });
    });
    return result;
}

/**
 * Period covered by a yearly file. Mapping option:
 *   "year_window": { "date": "PROBEDATUM", "start_month": 5 }
 * File _YY covers start_month/20YY up to (not including) start_month/20YY+1
 * (start_month 5 = VFP milk year May-April). DBF dates are read as UTC.
 */
function yearWindow(db) {
    const sm = parseInt(db.year_window.start_month || 1, 10) - 1;
    const year = 2000 + db._yy;
    return {
        field: db.year_window.date,
        from: Date.UTC(year, sm, 1),
        to: Date.UTC(year + 1, sm, 1)
    };
}

/** Indexes of mapped values used to detect a row repeated in a later yearly file (DEF_* placeholders excluded). */
function dedupKeyIndexes(db) {
    const sflds = (db.source_flds || '').split(',').map(s => s.trim().toUpperCase());
    return sflds.map((f, i) => (f.startsWith('DEF_') ? -1 : i)).filter(i => i >= 0);
}

// ==================== LOOKUPS ====================
/**
 * Mapping option "lookups": derive a value from an already imported MySQL table.
 * Used in source_flds as LOOKUP_<NAME>. Example (mikas_ext has no transid in VFP):
 *   "lookups": { "TRANSID": {
 *       "table": "transponder", "return": "transid",
 *       "match": { "genonr": "GENONR", "prodnr": "PRODUZENT" },   // dest column → source field
 *       "date": "DATUM", "valid_from": "tr_vondate", "valid_to": "tr_bisdate",  // optional validity
 *       "order": ["tr_vondate DESC", "transid DESC"]               // first valid candidate wins
 *   } }
 * Optional "filter": { "cod_art": "MilchSorte" } limits the lookup table to rows with these fixed values.
 * No match → empty string.
 */
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
function lookupKeyPart(v) {
    if (v === null || v === undefined) return '';
    const s = String(v).trim();
    return /^-?\d+(\.\d+)?$/.test(s) ? String(Number(s)) : s.toUpperCase();
}
function toDateStr(v) {
    if (v === null || v === undefined) return null;
    if (v instanceof Date) return isNaN(v) ? null : v.toISOString().slice(0, 10);
    const s = String(v).slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) && s !== '0000-00-00' ? s : null;
}

async function loadLookups(connection, db) {
    db._lookupData = {};
    for (const [name, cfg] of Object.entries(db.lookups)) {
        const cols = [cfg.return, ...Object.keys(cfg.match || {})];
        if (cfg.valid_from) cols.push(cfg.valid_from);
        if (cfg.valid_to) cols.push(cfg.valid_to);
        if (![cfg.table, ...cols].every(c => IDENT.test(c))) {
            throw new Error(`Invalid identifier in lookup ${name}`);
        }
        const order = (cfg.order || []).map(o => {
            const [c, dir] = o.trim().split(/\s+/);
            if (!IDENT.test(c)) throw new Error(`Invalid order column in lookup ${name}`);
            return `\`${c}\` ${String(dir).toUpperCase() === 'DESC' ? 'DESC' : 'ASC'}`;
        });
        const select = cols.map(c => `CAST(\`${c}\` AS CHAR) AS \`${c}\``).join(',');
        // optional "filter": fixed values, e.g. { "cod_art": "MilchSorte" } (compared trimmed, case-insensitive)
        const filterCols = Object.keys(cfg.filter || {});
        if (!filterCols.every(c => IDENT.test(c))) throw new Error(`Invalid filter column in lookup ${name}`);
        const where = filterCols.length
            ? ' WHERE ' + filterCols.map(c => `LOWER(TRIM(\`${c}\`)) = LOWER(TRIM(?))`).join(' AND ')
            : '';
        const [rows] = await connection.query(
            `SELECT ${select} FROM \`${cfg.table}\`` + where + (order.length ? ` ORDER BY ${order.join(',')}` : ''),
            filterCols.map(c => String(cfg.filter[c]))
        );
        const index = new Map();
        const matchCols = Object.keys(cfg.match || {});
        for (const r of rows) {
            const key = matchCols.map(c => lookupKeyPart(r[c])).join('|');
            if (!index.has(key)) index.set(key, []);
            index.get(key).push({
                value: r[cfg.return],
                from: cfg.valid_from ? toDateStr(r[cfg.valid_from]) : null,
                to: cfg.valid_to ? toDateStr(r[cfg.valid_to]) : null
            });
        }
        db._lookupData[name] = { cfg, index };
    }
}

function resolveLookup(db, name, record) {
    const lk = db._lookupData && db._lookupData[name];
    if (!lk) return '';
    const { cfg, index } = lk;
    const key = Object.values(cfg.match || {})
        .map(f => lookupKeyPart(getFieldCaseInsensitive(record, f))).join('|');
    const candidates = index.get(key);
    if (!candidates) return '';
    const d = cfg.date ? toDateStr(getFieldCaseInsensitive(record, cfg.date)) : null;
    const hit = candidates.find(c => !d || ((!c.from || c.from <= d) && (!c.to || d <= c.to)));
    return hit ? hit.value : '';
}

// ==================== HELPERS ====================
/** "a,b,limit" or [..] -> "`a`,`b`,`limit`" (existing backticks are removed first). */
function quoteFields(flds) {
    const list = Array.isArray(flds) ? flds : String(flds || '').split(',');
    return list.map(f => '`' + String(f).replace(/`/g, '').trim() + '`').join(',');
}
function getFieldCaseInsensitive(record, fieldName) {
    if (record[fieldName] !== undefined) return record[fieldName];
    for (const key of Object.keys(record)) {
        if (key.toUpperCase() === fieldName.toUpperCase()) return record[key];
    }
    return undefined;
}

function fixUmlaut(text) {
    if (typeof text !== 'string') return text;
    return text
        .replace(/Ã¤/g, 'ä').replace(/Ã¼/g, 'ü').replace(/Ã¶/g, 'ö')
        .replace(/Ã„/g, 'Ä').replace(/Ãœ/g, 'Ü').replace(/Ã–/g, 'Ö')
        .replace(/ÃŸ/g, 'ß');
}

function sendMsg(event, type, msg, source, dest, detail) {
    if (type === 'table_complete') {
        event.reply('connect-db', JSON.stringify({ type, source, dest, msg: detail }));
    } else {
        event.reply('connect-db', JSON.stringify({ type, msg }));
    }
}

function sendProgress(event, progress, currentTable, currentRecord, totalRecords) {
    event.reply('connect-db', JSON.stringify({
        type: 'progress',
        progress,
        currentTable,
        currentRecord,
        totalRecords
    }));
}
