// Excel downloads with a clickable "Documents" column.
// online: links point to the ERP (opens the document after login); offline: a ZIP with the workbook and a documents folder, linked relatively.
const ExcelJS = require('exceljs');
const archiver = require('archiver');
const att = require('./attachments');

// columns: [{ header, key, width, type: 'money'|'text'|'date'|'int' }]; rows: objects; docs(row) → { entity, id, n } | null
async function build({ title, subtitle, columns, rows, docs, mode, base }) {
  const wb = new ExcelJS.Workbook(); wb.creator = 'SUPREME SCS ERP';
  const ws = wb.addWorksheet(title.slice(0, 31).replace(/[\\/?*[\]:]/g, ' '));
  const cols = [...columns, { header: 'Documents', key: '__docs', width: 18 }];
  ws.addRow([title]).font = { bold: true, size: 13 };
  if (subtitle) ws.addRow([subtitle]).font = { italic: true, color: { argb: 'FF666666' } };
  ws.addRow([]);
  const head = ws.addRow(cols.map((c) => c.header)); head.font = { bold: true }; head.eachCell((c) => { c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE9EEF5' } }; c.border = { bottom: { style: 'thin' } }; });
  const files = []; // for offline zip
  rows.forEach((r) => {
    const row = ws.addRow(cols.map((c) => {
      const v = c.key === '__docs' ? null : r[c.key] ?? null;
      if (c.type === 'date' && /^\d{4}-\d{2}-\d{2}/.test(v || '')) return new Date(Date.UTC(+v.slice(0, 4), +v.slice(5, 7) - 1, +v.slice(8, 10)));
      return v;
    }));
    cols.forEach((c, i) => { if (c.type === 'money') row.getCell(i + 1).numFmt = '#,##0.00;[Red]-#,##0.00'; if (c.type === 'date') row.getCell(i + 1).numFmt = 'dd-mm-yyyy'; });
    const d = docs && docs(r);
    if (!d) return;
    const cell = row.getCell(cols.length);
    if (mode === 'offline') {
      const list = att.list(d.entity, d.id); if (!list.length) return;
      const folder = `documents/${String(r.__folder || `${d.entity}-${d.id}`).replace(/[\\/:*?"<>|]/g, '-')}`;
      list.forEach((a, k) => files.push({ src: att.filePath(a), name: `${folder}/${String(k + 1).padStart(2, '0')}-${a.original_name}` }));
      const target = list.length === 1 ? `${folder}/01-${list[0].original_name}` : `${folder}/`;
      cell.value = { text: list.length === 1 ? 'Open document' : `Open folder (${list.length} files)`, hyperlink: target };
    } else cell.value = { text: d.n === 1 ? 'Open document' : `Open ${d.n} documents`, hyperlink: `${base}/docs/${d.entity}/${d.id}` };
    cell.font = { color: { argb: 'FF0563C1' }, underline: true };
  });
  cols.forEach((c, i) => { ws.getColumn(i + 1).width = c.width || 14; });
  ws.views = [{ state: 'frozen', ySplit: head.number }];
  ws.autoFilter = { from: { row: head.number, column: 1 }, to: { row: head.number, column: cols.length } };
  return { wb, files };
}
async function sendXlsx(res, filename, opts) {
  const { wb } = await build({ ...opts, mode: 'online' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.xlsx"`);
  await wb.xlsx.write(res); res.end();
}
async function sendZip(res, filename, opts) {
  const { wb, files } = await build({ ...opts, mode: 'offline' });
  const buf = await wb.xlsx.writeBuffer();
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.zip"`);
  const z = archiver('zip', { zlib: { level: 6 } });
  z.on('error', (e) => res.destroy(e));
  z.pipe(res);
  z.append(buf, { name: `${filename}/${filename}.xlsx` });
  files.forEach((f) => z.file(f.src, { name: `${filename}/${f.name}` }));
  z.append('Open the Excel file from this folder (after extracting the ZIP). The links in the Documents column open the attached invoices from the documents folder.\r\n', { name: `${filename}/README.txt` });
  await z.finalize();
}
module.exports = { sendXlsx, sendZip, build };
