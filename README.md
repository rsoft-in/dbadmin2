# DBAdmin

A general-purpose database migration tool for VFP (FoxPro) and MS Access databases to MySQL.

## Features

- **VFP/DBF Import** - Import from folder of .dbf files to MySQL
- **Access Import** - Import from .accdb/.mdb files to MySQL (requires mdbtools)
- **Mapping Configurations** - Define table/field mappings in JSON files
- **Mapping Editor** - Create and edit mappings from the UI
- **Progress Tracking** - Real-time progress bar and log output
- **Configurable** - Settings for paths, batch size, and tools

## Usage

1. Select source type (VFP/DBF folder or Access file)
2. Pick a mapping configuration (or create a new one)
3. Select source database/folder
4. Enter MySQL destination credentials
5. Click Import

## Mapping Configs

Mappings are stored in the `mappings/` folder as JSON files. Each mapping defines:
- Source table name
- Source fields (comma-separated)
- Destination table name
- Destination fields (comma-separated)
- Enabled/Clear flags

### Special field values in mappings:
- `DEF_DATE` - Current datetime
- `DEF_EMPTY` - Empty string
- `DEF_NULL` - NULL value
- `DEF_USER` - Default user string
- `DEF_VAL_xxx` - Literal value "xxx"
- `FIELD;suffix` - Concatenate field value with suffix (e.g. `VONJAHR;-01-01`)

## Requirements

- Node.js 18+
- For Access imports: [mdbtools](https://github.com/mdbtools/mdbtools) (set path in Settings)

## Development

```bash
npm install
npm start
```

## Packaging

```bash
npx electron-packager . dbadmin --platform win32 --arch x64 --out dist/ --overwrite --icon res/db.ico
```
