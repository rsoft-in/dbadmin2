// Minimal Markdown -> DOCX converter (no external deps).
// Builds a valid .docx (OOXML) by writing the required XML parts and zipping them.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const inPath = process.argv[2];
const outPath = process.argv[3];
if (!inPath || !outPath) {
    console.error('Usage: node md_to_docx.js <input.md> <output.docx>');
    process.exit(1);
}

const md = fs.readFileSync(inPath, 'utf-8');

// ---------- XML escaping ----------
function esc(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// ---------- Inline formatting (bold, code) -> runs ----------
function inlineRuns(text) {
    // Tokenize **bold**, `code`, and plain
    const runs = [];
    let i = 0;
    const re = /(\*\*([^*]+)\*\*|`([^`]+)`)/g;
    let last = 0, m;
    while ((m = re.exec(text)) !== null) {
        if (m.index > last) runs.push({ t: text.slice(last, m.index) });
        if (m[2] !== undefined) runs.push({ t: m[2], bold: true });
        else if (m[3] !== undefined) runs.push({ t: m[3], code: true });
        last = m.index + m[0].length;
    }
    if (last < text.length) runs.push({ t: text.slice(last) });
    if (runs.length === 0) runs.push({ t: text });
    return runs;
}

function runXml(r) {
    const props = [];
    if (r.bold) props.push('<w:b/>');
    if (r.code) props.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:sz w:val="18"/>');
    const rpr = props.length ? `<w:rPr>${props.join('')}</w:rPr>` : '';
    return `<w:r>${rpr}<w:t xml:space="preserve">${esc(r.t)}</w:t></w:r>`;
}

function para(text, { style, bold, size } = {}) {
    const runs = inlineRuns(text).map(runXml).join('');
    const pprParts = [];
    if (style) pprParts.push(`<w:pStyle w:val="${style}"/>`);
    const ppr = pprParts.length ? `<w:pPr>${pprParts.join('')}</w:pPr>` : '';
    return `<w:p>${ppr}${runs}</w:p>`;
}

function heading(text, level) {
    const sizes = { 1: 36, 2: 28, 3: 24 };
    const runs = inlineRuns(text).map(r => {
        return `<w:r><w:rPr><w:b/><w:sz w:val="${sizes[level] || 24}"/><w:color w:val="1F3864"/></w:rPr><w:t xml:space="preserve">${esc(r.t)}</w:t></w:r>`;
    }).join('');
    return `<w:p><w:pPr><w:spacing w:before="200" w:after="80"/></w:pPr>${runs}</w:p>`;
}

function tableXml(rows) {
    const border = '<w:tblBorders>' +
        ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(s =>
            `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>`).join('') +
        '</w:tblBorders>';
    const grid = rows[0].map(() => '<w:gridCol/>').join('');
    const body = rows.map((cells, ri) => {
        const tcs = cells.map(c => {
            const runs = inlineRuns(c).map(r => {
                const b = (ri === 0 || r.bold) ? '<w:b/>' : '';
                return `<w:r><w:rPr>${b}<w:sz w:val="18"/></w:rPr><w:t xml:space="preserve">${esc(r.t)}</w:t></w:r>`;
            }).join('');
            const shade = ri === 0 ? '<w:shd w:val="clear" w:fill="D9E2F3"/>' : '';
            return `<w:tc><w:tcPr>${shade}</w:tcPr><w:p>${runs}</w:p></w:tc>`;
        }).join('');
        return `<w:tr>${tcs}</w:tr>`;
    }).join('');
    return `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/>${border}</w:tblPr><w:tblGrid>${grid}</w:tblGrid>${body}</w:tbl>`;
}

// ---------- Parse markdown line by line ----------
const lines = md.split(/\r\n|\n/);
const body = [];
let i = 0;
let inCode = false;
let codeBuf = [];

while (i < lines.length) {
    let line = lines[i];

    // Code fence
    if (/^```/.test(line)) {
        if (!inCode) { inCode = true; codeBuf = []; }
        else {
            inCode = false;
            for (const cl of codeBuf) {
                body.push(`<w:p><w:pPr><w:shd w:val="clear" w:fill="F2F2F2"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/><w:sz w:val="18"/></w:rPr><w:t xml:space="preserve">${esc(cl)}</w:t></w:r></w:p>`);
            }
        }
        i++; continue;
    }
    if (inCode) { codeBuf.push(line); i++; continue; }

    // Table detection: a line with | and next line is separator
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
        const rows = [];
        const parseRow = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
        rows.push(parseRow(line));
        i += 2; // skip header + separator
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
            rows.push(parseRow(lines[i]));
            i++;
        }
        body.push(tableXml(rows));
        continue;
    }

    // Headings
    let hm = line.match(/^(#{1,6})\s+(.*)$/);
    if (hm) { body.push(heading(hm[2], Math.min(hm[1].length, 3))); i++; continue; }

    // Horizontal rule
    if (/^---+\s*$/.test(line)) {
        body.push('<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="BFBFBF"/></w:pBdr></w:pPr></w:p>');
        i++; continue;
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
        body.push(para(line.replace(/^>\s?/, ''), {}));
        i++; continue;
    }

    // List item
    let lm = line.match(/^(\s*)([-*]|\d+\.)\s+(.*)$/);
    if (lm) {
        const runs = inlineRuns('• ' + lm[3]).map(runXml).join('');
        body.push(`<w:p><w:pPr><w:ind w:left="360"/></w:pPr>${runs}</w:p>`);
        i++; continue;
    }

    // Blank
    if (line.trim() === '') { body.push('<w:p/>'); i++; continue; }

    // Normal paragraph
    body.push(para(line, {}));
    i++;
}

const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:body>${body.join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134"/></w:sectPr></w:body>
</w:document>`;

const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

// ---------- Build ZIP (store/deflate) manually ----------
function crc32(buf) {
    let c, table = crc32.table || (crc32.table = (() => {
        const t = [];
        for (let n = 0; n < 256; n++) {
            c = n;
            for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
            t[n] = c >>> 0;
        }
        return t;
    })());
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) crc = (crc >>> 8) ^ table[(crc ^ buf[i]) & 0xFF];
    return (crc ^ 0xFFFFFFFF) >>> 0;
}

function zip(files) {
    const chunks = [];
    const central = [];
    let offset = 0;
    for (const f of files) {
        const nameBuf = Buffer.from(f.name, 'utf-8');
        const data = Buffer.from(f.data, 'utf-8');
        const comp = zlib.deflateRawSync(data);
        const crc = crc32(data);

        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0, 6);
        local.writeUInt16LE(8, 8); // deflate
        local.writeUInt16LE(0, 10);
        local.writeUInt16LE(0, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(comp.length, 18);
        local.writeUInt32LE(data.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        chunks.push(local, nameBuf, comp);

        const cen = Buffer.alloc(46);
        cen.writeUInt32LE(0x02014b50, 0);
        cen.writeUInt16LE(20, 4);
        cen.writeUInt16LE(20, 6);
        cen.writeUInt16LE(0, 8);
        cen.writeUInt16LE(8, 10);
        cen.writeUInt16LE(0, 12);
        cen.writeUInt16LE(0, 14);
        cen.writeUInt32LE(crc, 16);
        cen.writeUInt32LE(comp.length, 20);
        cen.writeUInt32LE(data.length, 24);
        cen.writeUInt16LE(nameBuf.length, 28);
        cen.writeUInt32LE(offset, 42);
        central.push(cen, nameBuf);

        offset += local.length + nameBuf.length + comp.length;
    }
    const centralStart = offset;
    let centralSize = 0;
    for (const c of central) centralSize += c.length;

    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(centralStart, 16);

    return Buffer.concat([...chunks, ...central, end]);
}

const docx = zip([
    { name: '[Content_Types].xml', data: contentTypes },
    { name: '_rels/.rels', data: rels },
    { name: 'word/document.xml', data: documentXml },
]);

fs.writeFileSync(outPath, docx);
console.log('Wrote', outPath, '(' + docx.length + ' bytes)');
