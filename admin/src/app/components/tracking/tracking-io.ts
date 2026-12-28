/**
 * Reading and writing Tracking files (no Angular in here).
 *
 * One column list drives the export, the import matching and the template, so
 * a file exported from this page can always be edited and imported back.
 * Spreadsheet formats use SheetJS, loaded only when one is actually needed.
 */
import type * as XLSXTypes from 'xlsx';
import type { TrackingRecord, PayStatus, QuotStage } from '../services/tracking';

// ─── Columns ──────────────────────────────────────────────────────────────────

export type ColumnKey =
  | 'ticketNumber' | 'quoteName' | 'customerName' | 'customerEmail' | 'customerPhone'
  | 'amount' | 'paidAmount' | 'balance' | 'paymentStatus' | 'paymentMethod' | 'paidAt'
  | 'quotationStatus' | 'createdAt' | 'expiresAt'
  | 'bankTransferRef' | 'bankTransferNotes' | 'notes' | 'razorpayId';

/** Columns an import can change. Everything else comes from the CRM. */
export type ImportField =
  | 'quotationStatus' | 'paymentStatus' | 'paidAmount' | 'paymentMethod' | 'paidAt'
  | 'bankTransferRef' | 'bankTransferNotes' | 'notes';

export interface ColumnDef {
  key: ColumnKey;
  label: string;
  type: 'text' | 'money' | 'date';
  group: 'Quote' | 'Customer' | 'Payment' | 'Notes';
  width: number;
  /** Other headings recognised on import. */
  aliases?: string[];
  /** Left out of a new export unless chosen. */
  optional?: boolean;
}

export const COLUMNS: ColumnDef[] = [
  { key: 'ticketNumber', label: 'Quote No', type: 'text', group: 'Quote', width: 12,
    aliases: ['Ticket #', 'Ticket', 'Ticket Number', 'Quote No #', 'Quote Number', 'Quotation No', 'Quotation Number', 'Quote ID', 'Quote'] },
  { key: 'quoteName', label: 'Quote Name', type: 'text', group: 'Quote', width: 28 },
  { key: 'customerName', label: 'Customer', type: 'text', group: 'Customer', width: 24 },
  { key: 'customerEmail', label: 'Email', type: 'text', group: 'Customer', width: 28 },
  { key: 'customerPhone', label: 'Phone', type: 'text', group: 'Customer', width: 16 },
  { key: 'amount', label: 'Quote Amount', type: 'money', group: 'Payment', width: 14 },
  { key: 'paidAmount', label: 'Paid Amount', type: 'money', group: 'Payment', width: 14,
    aliases: ['Amount Paid', 'Paid', 'Received', 'Amount Received', 'Received Amount'] },
  { key: 'balance', label: 'Balance Due', type: 'money', group: 'Payment', width: 14 },
  { key: 'paymentStatus', label: 'Payment Status', type: 'text', group: 'Payment', width: 16,
    aliases: ['Pay Status'] },
  { key: 'paymentMethod', label: 'Payment Method', type: 'text', group: 'Payment', width: 16,
    aliases: ['Method', 'Payment Mode', 'Mode', 'Paid Via'] },
  { key: 'paidAt', label: 'Payment Date', type: 'date', group: 'Payment', width: 14,
    aliases: ['Paid On', 'Paid At', 'Paid Date', 'Date Paid'] },
  { key: 'bankTransferRef', label: 'Payment Reference', type: 'text', group: 'Payment', width: 20,
    aliases: ['Bank Ref', 'Reference', 'Reference Number', 'Ref', 'Ref No', 'UTR', 'UTR Number', 'Transaction ID', 'Cheque Number'] },
  { key: 'quotationStatus', label: 'Stage', type: 'text', group: 'Quote', width: 20,
    aliases: ['Quot. Status', 'Quotation Status', 'Quote Status', 'Quotation Stage', 'Quote Stage'] },
  { key: 'createdAt', label: 'Created', type: 'date', group: 'Quote', width: 14 },
  { key: 'expiresAt', label: 'Expires', type: 'date', group: 'Quote', width: 14 },
  { key: 'bankTransferNotes', label: 'Transfer Notes', type: 'text', group: 'Notes', width: 28,
    aliases: ['Bank Transfer Notes', 'Payment Notes'] },
  { key: 'notes', label: 'Notes', type: 'text', group: 'Notes', width: 36, aliases: ['Note', 'Remarks', 'Comments'] },
  { key: 'razorpayId', label: 'Razorpay Payment ID', type: 'text', group: 'Payment', width: 24, optional: true },
];

export const IMPORT_FIELDS: { key: ImportField; label: string; hint: string }[] = [
  { key: 'quotationStatus', label: 'Stage', hint: 'Created, In Progress, Processing, Awaiting Payment, Payment Completed, Delivered, Closed or Cancelled' },
  { key: 'paymentStatus', label: 'Payment Status', hint: 'Pending, Paid, Partially paid, Failed or Refunded' },
  { key: 'paidAmount', label: 'Paid Amount', hint: 'Total received so far, e.g. 12500' },
  { key: 'paymentMethod', label: 'Payment Method', hint: 'UPI, Card, Cash, Bank Transfer, NEFT, RTGS, IMPS, Cheque…' },
  { key: 'paidAt', label: 'Payment Date', hint: 'Day first, e.g. 25/12/2026 or 25 Dec 2026' },
  { key: 'bankTransferRef', label: 'Payment Reference', hint: 'UTR, cheque or receipt number (up to 100 characters)' },
  { key: 'bankTransferNotes', label: 'Transfer Notes', hint: 'Up to 500 characters' },
  { key: 'notes', label: 'Notes', hint: 'Up to 2,000 characters' },
];

const TEMPLATE_KEYS: ColumnKey[] = ['ticketNumber', 'customerName', 'quoteName', 'amount',
  'quotationStatus', 'paymentStatus', 'paidAmount', 'paymentMethod', 'paidAt',
  'bankTransferRef', 'bankTransferNotes', 'notes'];

export const PAY_STATUS_LABELS: Record<PayStatus, string> = {
  pending: 'Pending', paid: 'Paid', partially_paid: 'Partially paid', failed: 'Failed', refunded: 'Refunded',
};
const STAGES: QuotStage[] = ['Created', 'In Progress', 'Processing', 'Awaiting Payment',
  'Payment Completed', 'Delivered', 'Closed', 'Cancelled'];
const METHODS = ['UPI', 'Card', 'Net Banking', 'Cash', 'Bank Transfer', 'NEFT', 'RTGS', 'IMPS', 'Cheque', 'Wallet', 'EMI'];

// ─── Small helpers ────────────────────────────────────────────────────────────

const pad = (n: number) => String(n).padStart(2, '0');
const squash = (v: unknown) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/** Timestamp → the calendar day the user sees on screen (YYYY-MM-DD). */
export function toLocalDay(value: string | null | undefined): string {
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const EXCEL_EPOCH = Date.UTC(1899, 11, 30);
const dayToSerial = (day: string) => (Date.parse(`${day}T00:00:00Z`) - EXCEL_EPOCH) / 86_400_000;
const serialToDay = (n: number) => new Date(EXCEL_EPOCH + Math.floor(n) * 86_400_000).toISOString().slice(0, 10);

type Cell = string | number;

function cellValue(r: TrackingRecord, key: ColumnKey): Cell {
  switch (key) {
    case 'amount': return Number(r.amount) || 0;
    case 'paidAmount': return Number(r.paidAmount) || 0;
    case 'balance': return r.paymentStatus === 'paid' ? 0
      : Math.max(0, Math.round(((Number(r.amount) || 0) - (Number(r.paidAmount) || 0)) * 100) / 100);
    case 'paymentStatus': return PAY_STATUS_LABELS[r.paymentStatus] ?? r.paymentStatus;
    case 'createdAt': case 'expiresAt': case 'paidAt': return toLocalDay(r[key]);
    case 'razorpayId': return r._paymentId ?? '';
    default: {
      const v = String(r[key] ?? '');
      return v === '—' ? '' : v; // the service's "no value" dash
    }
  }
}

const columnsFor = (keys: ColumnKey[]) => COLUMNS.filter(c => keys.includes(c.key));

export interface ExportSummary {
  count: number; amount: number; paid: number; balance: number;
  byStatus: { label: string; count: number; amount: number }[];
}

export function summarise(records: TrackingRecord[]): ExportSummary {
  const sum = (list: TrackingRecord[], key: ColumnKey) =>
    Math.round(list.reduce((s, r) => s + Number(cellValue(r, key)), 0) * 100) / 100;
  return {
    count: records.length,
    amount: sum(records, 'amount'), paid: sum(records, 'paidAmount'), balance: sum(records, 'balance'),
    byStatus: (Object.keys(PAY_STATUS_LABELS) as PayStatus[]).map(s => {
      const list = records.filter(r => r.paymentStatus === s);
      return { label: PAY_STATUS_LABELS[s], count: list.length, amount: sum(list, 'amount') };
    }).filter(s => s.count),
  };
}

// ─── Export ───────────────────────────────────────────────────────────────────

export type ExportFormat = 'xlsx' | 'csv' | 'pdf' | 'ods' | 'json';

/** Text a spreadsheet would run as a formula gets a leading apostrophe. Phone numbers stay as they are. */
const csvSafe = (v: string) => (/^[=@\t\r]/.test(v) || (/^[+-]/.test(v) && !/^[+-][\d\s().-]*$/.test(v)) ? `'${v}` : v);

function toCsv(rows: Cell[][]): string {
  const cell = (c: Cell) => (typeof c === 'number' ? String(c) : `"${csvSafe(c).replace(/"/g, '""')}"`);
  return '\uFEFF' + rows.map(r => r.map(cell).join(',')).join('\r\n');
}

export const buildCsv = (records: TrackingRecord[], keys: ColumnKey[]): string => {
  const cols = columnsFor(keys);
  return toCsv([cols.map(c => c.label), ...records.map(r => cols.map(c => cellValue(r, c.key)))]);
};

export const buildJson = (records: TrackingRecord[], keys: ColumnKey[]): string => {
  const cols = columnsFor(keys);
  return JSON.stringify(records.map(r => Object.fromEntries(cols.map(c => [c.label, cellValue(r, c.key)]))), null, 2);
};

function dataSheet(X: typeof XLSXTypes, records: TrackingRecord[], cols: ColumnDef[], dateFormat = 'dd mmm yyyy'): XLSXTypes.WorkSheet {
  const ws = X.utils.aoa_to_sheet([cols.map(c => c.label)]);
  records.forEach((r, i) => cols.forEach((c, j) => {
    const v = cellValue(r, c.key);
    if (v === '') return;
    ws[X.utils.encode_cell({ r: i + 1, c: j })] =
      c.type === 'date' ? { t: 'n', v: dayToSerial(String(v)), z: dateFormat }
      : c.type === 'money' ? { t: 'n', v: Number(v), z: '#,##0.00' }
      : { t: 's', v: String(v).slice(0, 32_767) }; // Excel's limit for one cell
  }));
  const range = { s: { r: 0, c: 0 }, e: { r: records.length, c: cols.length - 1 } };
  ws['!ref'] = X.utils.encode_range(range);
  ws['!autofilter'] = { ref: ws['!ref'] };
  ws['!cols'] = cols.map(c => ({ wch: c.width }));
  return ws;
}

const loadXlsx = (): Promise<typeof XLSXTypes> => import('xlsx');

export async function buildWorkbook(
  records: TrackingRecord[], keys: ColumnKey[], format: 'xlsx' | 'ods', scope: string,
): Promise<ArrayBuffer> {
  const X = await loadXlsx();
  const wb = X.utils.book_new();
  // The OpenDocument writer only supports "/" between date parts.
  X.utils.book_append_sheet(wb, dataSheet(X, records, columnsFor(keys), format === 'ods' ? 'dd/mm/yyyy' : undefined), 'Tracking');

  const s = summarise(records);
  const info = X.utils.aoa_to_sheet([
    ['Quotation tracking summary'],
    ['Exported', new Date().toLocaleString('en-IN')],
    ['Records', scope],
    [],
    ['Quotes', s.count],
    ['Total quoted (INR)', s.amount],
    ['Total paid (INR)', s.paid],
    ['Balance due (INR)', s.balance],
    [],
    ['Payment status', 'Quotes', 'Amount (INR)'],
    ...s.byStatus.map(b => [b.label, b.count, b.amount]),
  ]);
  info['!cols'] = [{ wch: 24 }, { wch: 28 }, { wch: 16 }];
  X.utils.book_append_sheet(wb, info, 'Summary');
  return X.write(wb, { type: 'array', bookType: format, compression: true });
}

/** Excel file with the user's own quotes, ready to edit and import back. */
export async function buildTemplate(records: TrackingRecord[]): Promise<ArrayBuffer> {
  const X = await loadXlsx();
  const wb = X.utils.book_new();
  X.utils.book_append_sheet(wb, dataSheet(X, records, columnsFor(TEMPLATE_KEYS)), 'Tracking');
  const help = X.utils.aoa_to_sheet([
    ['How to use this file'],
    ['1. Change the cells you want to update on the "Tracking" sheet.'],
    ['2. Keep the Quote No column: it tells us which quote each row belongs to.'],
    ['3. Leave a cell blank to keep its current value. You can delete rows you do not need.'],
    ['4. Save, then choose Import on the Tracking page. You will see every change before it is saved.'],
    [],
    ['Column', 'What you can enter'],
    ...IMPORT_FIELDS.map(f => [f.label, f.hint]),
    [],
    ['Customer, Quote Name and Quote Amount come from your CRM and are only shown for reference.'],
  ]);
  help['!cols'] = [{ wch: 24 }, { wch: 100 }];
  X.utils.book_append_sheet(wb, help, 'Instructions');
  return X.write(wb, { type: 'array', bookType: 'xlsx', compression: true });
}

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const money = (n: number) => '₹' + n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Print-ready page; the browser's print window saves it as a PDF in any language. */
export function buildPrintHtml(records: TrackingRecord[], keys: ColumnKey[], title: string, scope: string): string {
  const cols = columnsFor(keys);
  const s = summarise(records);
  const show = (r: TrackingRecord, c: ColumnDef) => {
    const v = cellValue(r, c.key);
    if (v === '') return '';
    if (c.type === 'money') return money(Number(v));
    if (c.type === 'date') return formatDay(String(v));
    return esc(v);
  };
  const size = cols.length > 13 ? 6.5 : cols.length > 9 ? 7.5 : 9;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title><style>
@page{size:A4 landscape;margin:10mm}
body{font-family:'DM Sans','Segoe UI',Arial,sans-serif;color:#0f172a;margin:0;font-size:${size}pt}
h1{font-size:15pt;margin:0 0 2pt}.meta{color:#64748b;margin:0 0 8pt;font-size:9pt}
.sum{display:flex;gap:18pt;margin-bottom:9pt;font-size:9pt}.sum b{display:block;font-size:12pt}
table{border-collapse:collapse;width:100%}thead{display:table-header-group}tr{break-inside:avoid}
th,td{border-bottom:.5pt solid #cbd5e1;padding:3pt 4pt;text-align:left;vertical-align:top;overflow-wrap:anywhere}
th{background:#f1f5f9;-webkit-print-color-adjust:exact;print-color-adjust:exact;overflow-wrap:normal}
.n{text-align:right;white-space:nowrap}
</style></head><body><h1>Quotation Tracking</h1>
<p class="meta">${esc(scope)} · Exported ${esc(new Date().toLocaleString('en-IN'))}</p>
<div class="sum"><span>Quotes<b>${s.count}</b></span><span>Total quoted<b>${money(s.amount)}</b></span><span>Paid<b>${money(s.paid)}</b></span><span>Balance due<b>${money(s.balance)}</b></span></div>
<table><thead><tr>${cols.map(c => `<th${c.type === 'money' ? ' class="n"' : ''}>${esc(c.label)}</th>`).join('')}</tr></thead><tbody>
${records.map(r => `<tr>${cols.map(c => `<td${c.type === 'money' ? ' class="n"' : ''}>${show(r, c)}</td>`).join('')}</tr>`).join('\n')}
</tbody></table></body></html>`;
}

export function download(data: BlobPart, fileName: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([data], { type: mime }));
  const a = Object.assign(document.createElement('a'), { href: url, download: fileName });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function printHtml(html: string): void {
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
  frame.onload = () => {
    const w = frame.contentWindow;
    if (!w) return;
    w.onafterprint = () => setTimeout(() => frame.remove());
    w.focus();
    w.print();
  };
  frame.srcdoc = html;
  document.body.appendChild(frame);
}

export const MIME: Record<Exclude<ExportFormat, 'pdf'>, string> = {
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  csv: 'text/csv;charset=utf-8',
  json: 'application/json',
};

// ─── Reading files ────────────────────────────────────────────────────────────

export const IMPORT_ACCEPT = '.xlsx,.xls,.xlsm,.xlsb,.ods,.csv,.tsv,.txt,.json';
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 5000;

/** `rows[0]` is line 1 of the file. */
export interface SheetData { name: string; rows: unknown[][]; }

/** A message written for the user; anything else thrown while reading is unexpected. */
export class ImportFileError extends Error {}

function decodeText(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf);
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('windows-1252').decode(buf); // older Excel "CSV" files
  }
}

/** CSV / TSV / semicolon / pipe text, including cells copied out of Excel. */
export function parseDelimited(input: string): string[][] {
  let text = input.replace(/^\uFEFF/, '');
  let delim = '';
  const sep = /^sep=(.)\r?\n/i.exec(text);
  if (sep) { delim = sep[1]; text = text.slice(sep[0].length); }
  if (!delim) {
    const firstLine = (text.split(/\r?\n/).find(l => l.trim()) ?? '').replace(/"[^"]*"/g, '');
    delim = ['\t', ',', ';', '|'].map(d => ({ d, n: firstLine.split(d).length }))
      .reduce((a, b) => (b.n > a.n ? b : a)).d;
  }

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let started = false; // this cell opened with a quote
  const endCell = () => { row.push(cell); cell = ''; started = false; };
  const endRow = () => { endCell(); rows.push(row); row = []; };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (ch === '"' && !cell && !started) { quoted = started = true; }
    else if (ch === delim) endCell();
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; endRow(); }
    else cell += ch;
  }
  if (quoted) throw new ImportFileError('The file has an opening quote mark (") that is never closed. Check the text cells and try again.');
  if (cell || row.length) endRow();
  return rows;
}

export function parseJson(text: string): unknown[][] {
  let data: any;
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')); } catch {
    throw new ImportFileError('This JSON file is not valid. Export one from this page to see the expected layout.');
  }
  const list = Array.isArray(data) ? data : ['records', 'rows', 'data', 'quotes'].map(k => data?.[k]).find(Array.isArray);
  if (!list || !list.length || list.some((o: any) => !o || typeof o !== 'object' || Array.isArray(o))) {
    throw new ImportFileError('This JSON file does not contain a list of quotes.');
  }
  const heads = [...new Set<string>(list.flatMap((o: object) => Object.keys(o)))];
  return [heads, ...list.map((o: any) => heads.map(h => (o[h] !== null && typeof o[h] === 'object' ? '' : o[h] ?? '')))];
}

export async function readFile(file: File): Promise<SheetData[]> {
  const ext = file.name.toLowerCase().split('.').pop() ?? '';
  if (!IMPORT_ACCEPT.split(',').includes(`.${ext}`)) {
    throw new ImportFileError(`".${ext}" files cannot be imported. Use Excel (.xlsx, .xls), OpenDocument (.ods), CSV, TSV or JSON.`);
  }
  if (!file.size) throw new ImportFileError('This file is empty.');
  if (file.size > MAX_FILE_BYTES) throw new ImportFileError('This file is larger than 5 MB. Split it into smaller files.');

  const buf = await file.arrayBuffer();
  if (ext === 'json') return [{ name: file.name, rows: parseJson(decodeText(buf)) }];
  if (['csv', 'tsv', 'txt'].includes(ext)) return [{ name: file.name, rows: parseDelimited(decodeText(buf)) }];

  const X = await loadXlsx();
  let wb: XLSXTypes.WorkBook;
  try {
    wb = X.read(buf, { type: 'array', cellFormula: false, cellHTML: false });
  } catch (err) {
    throw new ImportFileError(/password|encrypt/i.test(String(err))
      ? 'This file is password protected. Remove the password and try again.'
      : 'This spreadsheet could not be read. Open it in Excel, save it again as .xlsx and retry.');
  }
  const sheets = wb.SheetNames.map(name => {
    const ws = wb.Sheets[name];
    if (!ws?.['!ref']) return { name, rows: [] };
    // Start at A1 so row numbers match what the user sees in Excel.
    const range = X.utils.decode_range(ws['!ref']);
    range.s = { r: 0, c: 0 };
    const rows = X.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true, defval: '', blankrows: true, range });
    // OpenDocument dates arrive as local-midnight Date objects (Excel's as numbers).
    return { name, rows: rows.map(r => r.map(c => (c instanceof Date ? toLocalDay(new Date(c.getTime() + 60_000).toISOString()) : c))) };
  }).filter(s => s.rows.length);
  if (!sheets.length) throw new ImportFileError('This spreadsheet is empty.');
  return sheets;
}

// ─── Matching columns ─────────────────────────────────────────────────────────

export type MapKey = 'ticketNumber' | ImportField;
/** Which file column (index) fills each field; -1 = not in the file. */
export type Mapping = Record<MapKey, number>;

const MAP_KEYS: MapKey[] = ['ticketNumber', ...IMPORT_FIELDS.map(f => f.key)];

export function autoMap(headers: unknown[]): Mapping {
  const heads = headers.map(squash);
  const used = new Set<number>();
  const mapping = {} as Mapping;
  for (const key of MAP_KEYS) {
    const def = COLUMNS.find(c => c.key === key)!;
    mapping[key] = -1;
    // In order of preference: the exact heading first, then its aliases.
    for (const name of [def.label, key, ...(def.aliases ?? [])].map(squash)) {
      const i = heads.findIndex((h, idx) => h === name && !used.has(idx));
      if (i >= 0) { mapping[key] = i; used.add(i); break; }
    }
  }
  return mapping;
}

/** The heading line: the first line (of the top 15) naming a quote number, else the first with content. */
export function findHeaderRow(rows: unknown[][]): number {
  const top = rows.slice(0, 15);
  const score = (r: unknown[]) => { const m = autoMap(r); return m.ticketNumber < 0 ? 0 : MAP_KEYS.filter(k => m[k] >= 0).length; };
  const best = top.reduce((b, r, i) => (score(r) > score(top[b] ?? []) ? i : b), 0);
  if (top[best] && score(top[best])) return best;
  return Math.max(0, rows.findIndex(r => r.some(c => String(c ?? '').trim())));
}

/** Prefer the sheet that has a quote number column (exports also carry a Summary sheet). */
export function bestSheet(sheets: SheetData[]): number {
  const i = sheets.findIndex(s => autoMap(s.rows[findHeaderRow(s.rows)] ?? []).ticketNumber >= 0);
  return Math.max(0, i);
}

// ─── Reading cells ────────────────────────────────────────────────────────────

const PAY_WORDS: Record<string, PayStatus> = {
  pending: 'pending', unpaid: 'pending', due: 'pending', notpaid: 'pending',
  paid: 'paid', fullypaid: 'paid', fullpaid: 'paid', completed: 'paid', success: 'paid',
  partial: 'partially_paid', partiallypaid: 'partially_paid', partlypaid: 'partially_paid', partpaid: 'partially_paid', partialpaid: 'partially_paid',
  failed: 'failed', refunded: 'refunded', refund: 'refunded',
};
const STAGE_WORDS: Record<string, QuotStage> = {
  ...Object.fromEntries(STAGES.map(s => [squash(s), s])),
  paid: 'Payment Completed', paymentdone: 'Payment Completed', canceled: 'Cancelled',
  awaitingpay: 'Awaiting Payment', open: 'Created', new: 'Created',
};
const METHOD_WORDS: Record<string, string> = {
  ...Object.fromEntries(METHODS.map(m => [squash(m), m])),
  nb: 'Net Banking', check: 'Cheque', bank: 'Bank Transfer', gpay: 'UPI', googlepay: 'UPI', phonepe: 'UPI',
  creditcard: 'Card', debitcard: 'Card',
};
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function makeDay(y: number, m: number, d: number): string | null {
  const t = new Date(Date.UTC(y, m - 1, d));
  return y >= 1990 && y <= 2100 && t.getUTCMonth() === m - 1 && t.getUTCDate() === d
    ? t.toISOString().slice(0, 10) : null;
}

/** Any common way of writing a date → YYYY-MM-DD, or null. Numeric dates are read day first. */
export function parseDay(v: unknown): string | null {
  if (typeof v === 'number') return v > 32_000 && v < 74_000 ? serialToDay(v) : null;
  const s = String(v).trim();
  // A full timestamp is a moment in time: use the day it falls on for this user.
  if (/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:?\d{2})$/.test(s)) return toLocalDay(s) || null;
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ,].*)?$/.exec(s);
  if (m) return makeDay(+m[1], +m[2], +m[3]);
  const year = (y: string) => (y.length === 2 ? 2000 + +y : +y);
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})(?:[ ,].*)?$/.exec(s);
  if (m) return makeDay(year(m[3]), +m[2], +m[1]);
  m = /^(\d{1,2})(?:st|nd|rd|th)?[-\s]+([a-z]{3,9})\.?,?[-\s]+(\d{4}|\d{2})(?:[ ,].*)?$/i.exec(s);
  if (m) return makeDay(year(m[3]), MONTHS.indexOf(m[2].slice(0, 3).toLowerCase()) + 1, +m[1]);
  m = /^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/i.exec(s);
  if (m) return makeDay(+m[3], MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) + 1, +m[2]);
  return null;
}

/** "₹1,20,000.50", "Rs. 500", 500 → number, or null. */
export function parseMoney(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).replace(/₹|\binr\b|\brs\b\.?|\/-/gi, '').replace(/[\s\u00a0]/g, '');
  if (!/^-?(\d+|\d{1,3}(,\d{2,3})+)(\.\d+)?$/.test(s)) return null;
  return Number(s.replace(/,/g, ''));
}

export const formatDay = (day: string): string => {
  const [y, m, d] = day.split('-');
  return d ? `${d} ${MONTHS[+m - 1][0].toUpperCase()}${MONTHS[+m - 1].slice(1)} ${y}` : '';
};

const isBlank = (v: unknown) => v === null || v === undefined || /^\s*(-|–|—|n\/a|nil)?\s*$/i.test(String(v));

export interface ImportRow {
  /** Line number in the user's file. */
  row: number;
  ticketNumber: string;
  values: Partial<Record<ImportField, string | number>>;
  /** Problem found while reading the cells; such rows are not sent to the server. */
  error: string;
}

function readCell(key: ImportField, raw: unknown): { value?: string | number; error?: string } {
  const shown = String(raw).trim().slice(0, 40);
  switch (key) {
    case 'paidAmount': {
      const n = parseMoney(raw);
      return n === null || n < 0 ? { error: `Paid Amount "${shown}" is not a valid amount.` } : { value: n };
    }
    case 'paidAt': {
      const d = parseDay(raw);
      return d ? { value: d } : { error: `Payment Date "${shown}" is not a valid date. Write it day first, e.g. 25/12/2026.` };
    }
    case 'paymentStatus': {
      const s = PAY_WORDS[squash(raw)];
      return s ? { value: s } : { error: `Payment Status "${shown}" is not recognised. Use Pending, Paid, Partially paid, Failed or Refunded.` };
    }
    case 'quotationStatus': {
      const s = STAGE_WORDS[squash(raw)];
      return s ? { value: s } : { error: `Stage "${shown}" is not recognised. Use ${STAGES.join(', ')}.` };
    }
    case 'paymentMethod': return { value: METHOD_WORDS[squash(raw)] ?? String(raw).trim() };
    // Undo the apostrophe the CSV export adds in front of formula-like text.
    default: return { value: String(raw).trim().replace(/^'(?=[=@+-])/, '') };
  }
}

/** File rows → values to import. Fully blank lines are skipped. */
export function readRows(rows: unknown[][], headerRow: number, mapping: Mapping): ImportRow[] {
  const out: ImportRow[] = [];
  const seen = new Map<string, number>();
  rows.forEach((cells, i) => {
    if (i <= headerRow || !cells.some(c => String(c ?? '').trim())) return;
    const errors: string[] = [];
    const id = cells[mapping.ticketNumber];
    const item: ImportRow = { row: i + 1, ticketNumber: isBlank(id) ? '' : String(id).trim().replace(/^#/, ''), values: {}, error: '' };

    if (!item.ticketNumber) errors.push('Quote No is missing.');
    else {
      const first = seen.get(item.ticketNumber.toLowerCase());
      if (first) errors.push(`Quote ${item.ticketNumber} is already on row ${first} of this file.`);
      else seen.set(item.ticketNumber.toLowerCase(), item.row);
    }
    for (const { key } of IMPORT_FIELDS) {
      const raw = mapping[key] >= 0 ? cells[mapping[key]] : '';
      if (isBlank(raw)) continue;
      const { value, error } = readCell(key, raw);
      if (error) errors.push(error); else item.values[key] = value;
    }
    item.error = errors.join(' ');
    out.push(item);
  });
  return out;
}

/** Splits rows into requests: at most `maxRows`, and small enough for the web server's 1 MB limit. */
export function chunkRows<T>(rows: T[], maxRows = 200, maxBytes = 600_000): T[][] {
  const chunks: T[][] = [];
  let size = 0;
  for (const r of rows) {
    const bytes = new TextEncoder().encode(JSON.stringify(r)).length;
    const last = chunks[chunks.length - 1];
    if (!last || last.length >= maxRows || size + bytes > maxBytes) { chunks.push([r]); size = bytes; }
    else { last.push(r); size += bytes; }
  }
  return chunks;
}

/** Rows that were not imported, with the reason, as a CSV the user can open and fix. */
export const buildProblemCsv = (rows: { row: number; ticketNumber: string; customerName: string; message: string }[]): string =>
  toCsv([['File Row', 'Quote No', 'Customer', 'Problem'], ...rows.map(r => [r.row, r.ticketNumber, r.customerName, r.message])]);
