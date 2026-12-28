import { TestBed } from '@angular/core/testing';
import { Observable, of, throwError } from 'rxjs';
import * as XLSX from 'xlsx';
import { ImportRequestRow, ImportResult, TrackingRecord, TrackingService } from '../services/tracking';
import { TrackingImport } from './tracking-import';
import {
  COLUMNS, ImportFileError, autoMap, bestSheet, buildCsv, buildJson, buildPrintHtml, buildTemplate, buildWorkbook,
  chunkRows, findHeaderRow, parseDay, parseDelimited, parseJson, parseMoney, readFile, readRows, summarise,
} from './tracking-io';

const rec = (over: Partial<TrackingRecord> = {}): TrackingRecord => ({
  id: 'q1', ticketNumber: '0012', quoteName: 'Mugs, "large"', customerName: 'தமிழ் & Co', customerEmail: '—', customerPhone: '+91 98765 43210',
  amount: 1250.5, paidAmount: 250, currency: 'INR', paymentStatus: 'partially_paid', quotationStatus: 'Awaiting Payment', paymentMethod: 'NEFT',
  bankTransferRef: 'UTR1', bankTransferNotes: '', manualPayments: [], notes: 'line 1\nline 2', createdAt: '2026-12-01T10:00:00',
  paidAt: '2026-12-05T10:00:00', expiresAt: '', timeline: [], ...over,
});
const ALL = COLUMNS.map(c => c.key);
const file = (data: BlobPart, name: string) => new File([data], name);
const expected = { quotationStatus: 'Awaiting Payment', paymentStatus: 'partially_paid', paidAmount: 250, paymentMethod: 'NEFT', paidAt: '2026-12-05', bankTransferRef: 'UTR1', notes: 'line 1\nline 2' };

const read = async (f: File) => {
  const sheets = await readFile(f);
  const { rows } = sheets[bestSheet(sheets)];
  const h = findHeaderRow(rows);
  return readRows(rows, h, autoMap(rows[h]));
};

describe('tracking files: export then import gives the same values', () => {
  const cases: [string, () => Promise<BlobPart> | BlobPart][] = [
    ['a.xlsx', () => buildWorkbook([rec()], ALL, 'xlsx', 'All')],
    ['a.ods', () => buildWorkbook([rec()], ALL, 'ods', 'All')],
    ['a.csv', () => buildCsv([rec()], ALL)],
    ['a.json', () => buildJson([rec()], ALL)],
    ['template.xlsx', () => buildTemplate([rec()])],
  ];
  it.each(cases)('%s', async (name, make) => {
    const rows = await read(file(await make(), name));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ row: 2, ticketNumber: '0012', values: expected, error: '' });
  });

  it('reads old Excel files and files from the previous CSV export', async () => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['My report'], [], ['Ticket #', 'Pay Status', 'Paid On', 'Quot. Status'], [1005, 'paid', '05/12/2026', 'Closed']]), 'S');
    const [row] = await read(file(XLSX.write(wb, { type: 'array', bookType: 'biff8' }), 'old.xls'));
    expect(row).toMatchObject({ row: 4, ticketNumber: '1005', values: { paymentStatus: 'paid', paidAt: '2026-12-05', quotationStatus: 'Closed' } });
  });
});

describe('tracking files: export', () => {
  it('stops spreadsheet formulas in text but leaves phone numbers alone, and undoes it on import', () => {
    const csv = buildCsv([rec({ notes: '=HYPERLINK("http://x")' })], ['ticketNumber', 'customerPhone', 'notes']);
    expect(csv).toContain(`"'=HYPERLINK(""http://x"")"`);
    expect(csv).toContain('"+91 98765 43210"');
    const rows = parseDelimited(csv);
    expect(readRows(rows, 0, autoMap(rows[0]))[0].values.notes).toBe('=HYPERLINK("http://x")');
  });

  it('escapes HTML in the PDF page and shows totals', () => {
    const html = buildPrintHtml([rec({ customerName: '<img src=x>' })], ALL, 't', 'All quotes');
    expect(html).not.toContain('<img');
    expect(html).toContain('₹1,250.50');
    expect(summarise([rec(), rec({ paymentStatus: 'paid', paidAmount: 1250.5 })])).toMatchObject({ count: 2, amount: 2501, paid: 1500.5, balance: 1000.5 });
  });
});

describe('tracking files: reading', () => {
  it.each([
    ['25/12/2026', '2026-12-25'], ['5-1-26', '2026-01-05'], ['2026-12-25', '2026-12-25'], ['25 Dec 2026', '2026-12-25'],
    ['December 25, 2026', '2026-12-25'], ['25th December 2026', '2026-12-25'], [46381, '2026-12-25'],
    ['12/25/2026', null], ['31/02/2026', null], ['soon', null], [5, null],
  ])('date %s → %s', (input, out) => expect(parseDay(input)).toBe(out));

  it.each([
    ['₹1,20,000.50', 120000.5], ['Rs. 500', 500], ['INR 1,200', 1200], ['500/-', 500], [42, 42], ['1.2.3', null], ['12a', null], ['1,2', null],
  ])('amount %s → %s', (input, out) => expect(parseMoney(input)).toBe(out));

  it('splits tabs, semicolons, quotes and line breaks', () => {
    expect(parseDelimited('a\tb\r\n1\t"x\ty"')).toEqual([['a', 'b'], ['1', 'x\ty']]);
    expect(parseDelimited('sep=;\na;b\n1;"q""q\nz"\n')).toEqual([['a', 'b'], ['1', 'q"q\nz']]);
    expect(() => parseDelimited('a,b\n"1,2')).toThrow(ImportFileError);
  });

  it('does not take a heading for a different field, nor use one column twice', () => {
    const m = autoMap(['Quote Name', 'Quote No', 'Notes', 'Paid']);
    expect(m).toMatchObject({ ticketNumber: 1, notes: 2, paidAmount: 3, bankTransferNotes: -1, paymentStatus: -1 });
  });

  it('explains problems row by row and skips blank lines', () => {
    const rows = [['Quote No', 'Payment Status', 'Paid Amount', 'Payment Date'],
      ['1', 'Partial', '10', ''], ['', '', '', ''], ['1', 'Paid', '', ''], ['', 'Paid', '', ''], ['2', 'maybe', 'lots', '12/25/2026'], ['3', '-', 'N/A', '—']];
    const out = readRows(rows, 0, autoMap(rows[0]));
    expect(out.map(r => r.row)).toEqual([2, 4, 5, 6, 7]);
    expect(out[0].error).toBe('');
    expect(out[1].error).toContain('already on row 2');
    expect(out[2].error).toContain('Quote No is missing');
    expect(out[3].error).toMatch(/Payment Status.*Paid Amount|Paid Amount.*Payment Date/s);
    expect(out[4]).toMatchObject({ error: '', values: {} });
  });

  it('refuses unsupported, empty and invalid files with a clear message', async () => {
    await expect(readFile(file('x', 'a.pdf'))).rejects.toThrow(/cannot be imported/);
    await expect(readFile(file('', 'a.csv'))).rejects.toThrow(/empty/);
    expect(() => parseJson('{')).toThrow(/not valid/);
    expect(() => parseJson('[1,2]')).toThrow(/list of quotes/);
  });

  it('keeps every request within the row and size limits', () => {
    expect(chunkRows(Array(401).fill({ a: 1 })).map(c => c.length)).toEqual([200, 200, 1]);
    expect(chunkRows(Array(5).fill({ a: 'x'.repeat(250_000) })).map(c => c.length)).toEqual([2, 2, 1]);
  });
});

describe('TrackingImport dialog', () => {
  const result = (r: ImportRequestRow, over: Partial<ImportResult> = {}): ImportResult => ({
    row: r.row, ticketNumber: r.ticketNumber, quoteId: 'q', customerName: 'C', status: 'update', message: '',
    changes: [{ field: 'notes', from: 'old', to: String(r.values['notes']), auto: false }], ...over,
  });
  const setup = async (reply: (rows: ImportRequestRow[], dry: boolean) => Observable<ImportResult[]>) => {
    const importTracking = vi.fn((rows: ImportRequestRow[], o: { dryRun: boolean }) => reply(rows, o.dryRun));
    TestBed.configureTestingModule({ imports: [TrackingImport], providers: [{ provide: TrackingService, useValue: { importTracking } }] });
    const fixture = TestBed.createComponent(TrackingImport);
    fixture.componentRef.setInput('all', [rec()]);
    fixture.detectChanges();
    const c = fixture.componentInstance;
    await c.openFile(file('Quote No,Notes\n1,a\n2,b\n,c\n', 'x.csv'));
    await c.preview();
    fixture.changeDetectorRef.markForCheck();
    fixture.detectChanges();
    return { c, importTracking, text: () => { fixture.changeDetectorRef.markForCheck(); fixture.detectChanges(); return (fixture.nativeElement as HTMLElement).textContent ?? ''; } };
  };

  it('previews first, then saves only the ticked rows with their previewed values', async () => {
    const { c, importTracking, text } = await setup((rows, dry) => of(rows.map(r => result(r, { status: dry ? 'update' : 'updated' }))));
    expect(c.step).toBe('review');
    expect(c.counts).toEqual({ all: 3, update: 2, unchanged: 0, error: 1 });
    expect(importTracking.mock.calls.map(x => x[1].dryRun)).toEqual([true]);
    expect(text()).toContain('Update 2 quotes');

    c.rows[1].include = false;
    const done = vi.fn(); c.imported.subscribe(done);
    await c.apply();
    expect(importTracking.mock.calls[1][0]).toEqual([{ row: 2, ticketNumber: '1', values: { notes: 'a' }, expected: [{ field: 'notes', from: 'old' }] }]);
    expect(c.updatedCount).toBe(1);
    expect(done).toHaveBeenCalledOnce();
    expect(text()).toContain('1 quote updated');
  });

  it('never claims success when the connection drops while saving', async () => {
    const { c, text } = await setup((rows, dry) => (dry ? of(rows.map(r => result(r))) : throwError(() => ({ status: 0 }))));
    await c.apply();
    expect(c.updatedCount).toBe(0);
    expect(c.failedRows).toHaveLength(2);
    expect(text()).toContain('2 rows were not imported');
  });
});
