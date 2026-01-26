const { app, BrowserWindow, ipcMain } = require('electron');
const { dialog } = require('electron');
const fs = require('fs-extra');
const mysql = require('mysql2');
const sqlite3 = require('sqlite3').verbose();
const { DBFFile } = require('dbffile');
const os = require('node:os');
const path = require('path');
const { versionMdbTools, version, tables, sqlAsString, sql } = require('@el3um4s/mdbtools');

const seperator = os.platform() == 'win32' ? "\\" : "/";

const dbPath = path.join(app.getPath('userData'), 'kaever.s3db');
const db = new sqlite3.Database(dbPath, (err) => {
    if (err) console.error('Database opening error: ', err);
    console.log('Connected to SQLite database.');
});

// Create a table if it doesn't exist
db.serialize(() => {
    db.run(`CREATE TABLE IF NOT EXISTS adressen (
        adr_kunu TEXT PRIMARY KEY, adr_nach TEXT, adr_vor TEXT, adr_firma TEXT, adr_str TEXT, 
        adr_zus TEXT, adr_plz TEXT, adr_ort TEXT, adr_tel_p TEXT, adr_tel_f TEXT, adr_anred  TEXT)`);
});

db.serialize(() => {
    db.run(`CREATE TABLE IF NOT EXISTS adr_bank (
        kundennr TEXT, konto TEXT, clearingnr TEXT)`);
});

db.serialize(() => {
    db.run(`CREATE TABLE IF NOT EXISTS transponder (
        transid TEXT, tr_vondate TEXT, tr_bisdate TEXT, kundennr TEXT, lieferart TEXT)`);
});

db.serialize(() => {
    db.run(`CREATE TABLE IF NOT EXISTS abrechnung (
        refnr TEXT PRIMARY KEY, refdate TEXT, tourdtvon TEXT, tourdtbis TEXT, gu_auszahl FLOAT, mengeltr FLOAT, mengekg FLOAT, modified TEXT, transid TEXT)`);
});

const createWindow = () => {
    const win = new BrowserWindow({
        width: 800,
        height: 550,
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

ipcMain.on('minimize-app', () => {
    var window = BrowserWindow.getFocusedWindow();
    window.minimize();
})

ipcMain.on('exit-app', () => {
    app.quit()
})

ipcMain.on('file-dialog', (event, args) => {
    let type = args['type'];
    let extensions = ['*'];
    if (type == 'md') {
        extensions = ['dbc'];
    }
    dialog.showOpenDialog(BrowserWindow, {
        properties: ['openFile', 'openDirectory'],
    }).then(result => {
        if (!result.canceled) {
            let file_path = result.filePaths[0];
            if (type == 'md' || type == 'comis') {
                let afile = result.filePaths[0].split(seperator);
                file_path = afile.slice(0, afile.length - 1).join(seperator);
            }
            event.reply('file-dialog', file_path)
        }
    }).catch(err => {
        console.log(err)
    })
});

ipcMain.on('connect-db', async (event, args) => {
    var filePath = args['sourcedb'];
    var dbType = args['sourcetype'];

    // Read mapping file
    switch (dbType) {
        case "md":
            // MySQL Connection
            const connection = mysql.createConnection({
                host: args['server'],
                user: args['user'],
                password: args['pwd'],
                database: args['destdb']
            });
            try {
                let rawData = fs.readFileSync(`res${seperator}md3.json`);
                let dbMap = JSON.parse(rawData);
                let files = fs.readdirSync(filePath);
                for (let i = 0; i < dbMap.length; i++) {
                    const db = dbMap[i];
                    let rowsIns = 0;
                    let rowsFailed = 0;
                    let srcFile = files.find((f) => f.toLowerCase() == db['source_tb'].toLowerCase());
                    if (srcFile.length > 0 && db['enabled']) {
                        if (db['clear']) {
                            let resClear = await clearDB(connection, db['dest_tb']);
                        }
                        let dbf = await DBFFile.open(`${filePath}${seperator}${srcFile}`);
                        let rows = await dbf.readRecords();
                        for (let j = 0; j < rows.length; j++) {
                            const record = rows[j];
                            let values = [];
                            let sflds = db['source_flds'].split(',');
                            for (let y = 0; y < sflds.length; y++) {
                                const sourceField = sflds[y].toUpperCase();
                                let value = '';
                                if (sourceField == 'DEF_DATE') {
                                    value = new Date();
                                } else if (sourceField == 'DEF_STRING') {
                                    value = "DEFAULT";
                                } else if (sourceField == 'DEF_EMPTY') {
                                    value = "";
                                } else if (sourceField == 'DEF_USER') {
                                    value = "super-admin";
                                } else if (sourceField.indexOf('DEF_VAL_') >= 0) {
                                    value = sourceField.replace('DEF_VAL_', '');
                                } else {
                                    if (sourceField.indexOf(';') > 0) {
                                        let sf = sourceField.split(';');
                                        if (record[sf[0]] != "") {
                                            value = record[sf[0]] + sf[1];
                                        } else {
                                            value = null;
                                        }
                                    } else {
                                        value = record[sourceField];
                                    }
                                }
                                if (value != null) {
                                    if ((`${value}`).indexOf(':') > 0) {
                                        const date = new Date(value);
                                        if (!isNaN(date)) {
                                            value = date.toISOString().slice(0, 19).replace('T', ' ');
                                        }
                                    }
                                }
                                values.push(value);
                            }
                            let paramPlaceholder = (("?,").repeat(sflds.length)).substring(0, (sflds.length * 2) - 1);
                            let query = `INSERT INTO ${db['dest_tb']} (${db['dest_flds']}) VALUES(${paramPlaceholder})`;
                            qryResult = await runQuery(connection, query, values)
                            if ((`${qryResult}`).indexOf('SUCCESS') >= 0) {
                                rowsIns++;
                            } else {
                                event.reply('connect-db', `ERROR: ${qryResult}`);
                                rowsFailed++;
                            }
                            event.reply('connect-db', `{ \"progress\": "${parseInt(((rowsIns + rowsFailed) * 100) / (rows.length))}" }`);
                        }
                        if (db['dest_tb'] == "adressen") {
                            let updResult = await runQuery(connection, "UPDATE adressen JOIN codes ON codes.cod_code = adressen.adr_anred AND codes.cod_art = 'ANR' SET adressen.adr_anred = codes.cod_bez");
                            let updResult2 = await runQuery(connection, "UPDATE adressen JOIN orte ON orte.ort_ord_nr = adressen.adr_ord_nr SET adressen.adr_plz = orte.ort_plz, adressen.adr_ort = orte.ort_ort");
                        }
                        if (db['dest_tb'] == "product") {
                            let updResult3 = await runQuery(connection, "UPDATE product JOIN codes ON codes.cod_code = product.productid AND codes.cod_art = 'MilchSorte' SET product.productname = codes.cod_bez");
                        }

                        let resp = `{"source": "${srcFile}", "dest": "${db['dest_tb']}", "msg": "${rows.length} Records, ${rowsIns} added, ${rowsFailed} failed."}`;
                        event.reply('connect-db', resp);
                    }
                }
            } catch (error) {
                event.reply('connect-db', `ERROR: ${error}`);
            }
            break;
        case "kaever":
            const windowPath = (os.platform() == 'win32') ? path.join(__dirname, '..', 'mdbtools-win') : null;
            try {
                let rawData = fs.readFileSync(`res${seperator}accdb.json`);
                let dbMap = JSON.parse(rawData);

                for (let i = 0; i < dbMap.length; i++) {
                    let rowsIns = 0;
                    const mapping = dbMap[i];
                    if (!mapping['enable']) continue;

                    if(mapping['clear']) {
                        try {
                            await new Promise((resolve, reject) => {
                                db.run(`DELETE FROM ${mapping['dest_tb']}`, [], function (err) {
                                    if (err) {
                                        event.reply('connect-db', `ERROR: ${err}`);
                                        reject(err);
                                    } else {
                                        resolve();
                                    }
                                });
                            });
                        } catch (delError) {
                            event.reply('connect-db', `ERROR: ${delError}`);
                        }
                    }

                    let sourceFields = mapping['source_flds'].split(',');
                    let sourceFunc = mapping['source_func'].split(',');
                    let qry = mapping['source_qry'] !== '' ? mapping['source_qry'] : `SELECT ${mapping['source_flds']} FROM ${mapping['source_tb']}`;
                    console.log(qry);
                    const list = await sql({
                        database: filePath,
                        windowsPath: windowPath,
                        sql: qry
                    });

                    const placeHolders = Array(mapping['dest_flds'].length).fill('?');

                    const insQuery = `INSERT INTO ${mapping['dest_tb']} (${mapping['dest_flds'].join(', ')}) 
                             VALUES (${placeHolders.join(',')})`;
                    for (let k = 0; k < list.length; k++) {
                        let data = [];
                        const item = list[k];
                        for (let j = 0; j < sourceFields.length; j++) {
                            let _val = item[sourceFields[j]] || '';
                            _val = fixUmlaut(_val);
                            _val = _val.replaceAll("&", os.platform() == 'win32' ? "+" : "_");
                            if (sourceFunc[j] != "") {
                                let _func = sourceFunc[j].split(';')
                                if (_func[0] == 'padl') {
                                    _val = _val.padStart(_func[2], _func[1]);
                                }
                                if (_func[0]=='DEF_DATE') {
                                    _val = new Date().toISOString().slice(0, 19).replace('T', ' ');
                                }
                                if (_func[0]=='DEF_NULL') {
                                    _val = null;
                                }
                            }
                            data.push(_val);
                        }
                        try {
                            await new Promise((resolve, reject) => {
                                db.run(insQuery, data, function (err) {
                                    if (err) {
                                        console.error("Row insert error:", err);
                                        reject(err);
                                    } else {
                                        rowsIns++;
                                        resolve();
                                    }
                                });
                            });

                            if (k % 5 === 0 || k === list.length - 1) {
                                let progressPercent = Math.round(((k + 1) * 100) / list.length);
                                event.reply('connect-db', JSON.stringify({ progress: progressPercent }));
                            }

                        } catch (rowError) {
                            event.reply('connect-db', `ERROR: Failed to insert record ${k}: ${rowError}`);
                        }
                    }

                    let resp = `{"source": "${mapping['source_tb']}", "dest": "${mapping['dest_tb']}", "msg": "${list.length} Records, ${rowsIns} added."}`;
                    event.reply('connect-db', resp);
                }
                event.reply('connect-db', 'COMPLETED');
            } catch (error) {
                event.reply('connect-db', `ERROR: ${error}`);
            }
            break;

        default:
            break;
    }

    async function clearDB(connection, tableName) {
        return new Promise((resolve, reject) => {
            try {
                connection.query(`DELETE FROM ${tableName}`, (err, res) => {
                    if (err) {
                        reject(err);
                    } else {
                        resolve('SUCCESS');
                    }
                });

            } catch (error) {
                reject(error);
            }
        });
    }

    async function runQuery(connection, query, data) {
        return new Promise((resolve, reject) => {
            try {
                connection.query(query, data, (err, res) => {
                    if (err) {
                        resolve(err);
                    } else {
                        resolve('SUCCESS');
                    }
                });
            } catch (error) {
                resolve(error);
            }
        });
    }

    function fixUmlaut(text) {
        let fixedText = text.replaceAll('Ã¤', 'ä');
        fixedText = fixedText.replaceAll('Ã¼', 'ü');
        fixedText = fixedText.replaceAll('Ã¶', 'ö');
        fixedText = fixedText.replaceAll('Ã„', 'Ä');
        return fixedText
    }
})