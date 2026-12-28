import { ChangeDetectionStrategy, ChangeDetectorRef, Component, EventEmitter, Input, OnDestroy, Output, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { A11yModule } from '@angular/cdk/a11y';
import { firstValueFrom, Subject, takeUntil } from 'rxjs';
import { ImportChange, ImportResult, TrackingRecord, TrackingService } from '../services/tracking';
import { describeHttpError } from '../services/api-error';
import {
  IMPORT_ACCEPT, IMPORT_FIELDS, ImportField, ImportFileError, ImportRow, MAX_IMPORT_ROWS, MIME, MapKey, Mapping, SheetData,
  PAY_STATUS_LABELS, autoMap, bestSheet, buildCsv, buildProblemCsv, buildTemplate, chunkRows, download, findHeaderRow,
  formatDay, parseDelimited, readFile, readRows,
} from './tracking-io';

type Step = 'file' | 'match' | 'review' | 'done';
type RowFilter = 'all' | 'update' | 'unchanged' | 'error';

export interface ReviewRow extends ImportResult { source: ImportRow; include: boolean; }

const PAGE = 100;
const FIELD_LABELS = Object.fromEntries(IMPORT_FIELDS.map(f => [f.key, f.label])) as Record<ImportField, string>;

@Component({
  selector: 'app-tracking-import',
  standalone: true,
  imports: [CommonModule, FormsModule, A11yModule],
  templateUrl: './tracking-import.html',
  styleUrls: ['./tracking-io.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:keydown.escape)': 'close()' },
})
export class TrackingImport implements OnDestroy {
  @Input({ required: true }) all: TrackingRecord[] = [];
  @Output() closed = new EventEmitter<void>();
  /** At least one quote was updated: the page should reload. */
  @Output() imported = new EventEmitter<void>();

  private readonly svc = inject(TrackingService);
  private readonly cdr = inject(ChangeDetectorRef);
  private readonly destroy$ = new Subject<void>();

  readonly accept = IMPORT_ACCEPT;
  readonly fields = IMPORT_FIELDS;
  readonly steps: { key: Step; label: string }[] = [
    { key: 'file', label: 'Choose file' }, { key: 'match', label: 'Match columns' },
    { key: 'review', label: 'Review changes' }, { key: 'done', label: 'Finished' },
  ];

  step: Step = 'file';
  busy = '';
  progress = 0;
  error = '';

  // ── File ──
  fileName = '';
  dragging = false;
  pasteOpen = false;
  pasteText = '';
  sheets: SheetData[] = [];
  sheetIndex = 0;

  // ── Columns ──
  headerRow = 0;
  headers: string[] = [];
  mapping: Mapping = autoMap([]);
  dataRowCount = 0;

  // ── Review ──
  rows: ReviewRow[] = [];
  filter: RowFilter = 'all';
  shown = PAGE;
  counts = { all: 0, update: 0, unchanged: 0, error: 0 };

  // ── Result ──
  updatedCount = 0;
  failedRows: ReviewRow[] = [];

  ngOnDestroy(): void { this.destroy$.next(); this.destroy$.complete(); }

  get stepIndex(): number { return this.steps.findIndex(s => s.key === this.step); }
  get sheet(): SheetData | undefined { return this.sheets[this.sheetIndex]; }
  get selectedCount(): number { return this.rows.filter(r => r.status === 'update' && r.include).length; }
  get visibleRows(): ReviewRow[] {
    return this.filter === 'all' ? this.rows : this.rows.filter(r => r.status === this.filter);
  }
  get hasMappedField(): boolean { return this.fields.some(f => this.mapping[f.key] >= 0); }

  close(): void {
    // Saving continues on the server either way; keep the outcome visible.
    if (this.busy === 'import') return;
    this.closed.emit();
  }

  // ─── Step 1: file ────────────────────────────────────────────────────────

  onPick(input: HTMLInputElement): void {
    const file = input.files?.[0];
    input.value = ''; // choosing the same file again must fire "change"
    if (file) void this.openFile(file);
  }

  onDrop(e: DragEvent): void {
    e.preventDefault();
    this.dragging = false;
    const file = e.dataTransfer?.files?.[0];
    if (file) void this.openFile(file);
  }

  async openFile(file: File): Promise<void> {
    if (this.busy) return;
    this.busy = 'read';
    this.error = '';
    try {
      this.useSheets(await readFile(file), file.name);
    } catch (err) {
      this.error = err instanceof ImportFileError ? err.message : 'This file could not be read. Check your connection and try again.';
    } finally {
      this.busy = '';
      this.cdr.markForCheck();
    }
  }

  usePaste(): void {
    this.error = '';
    try {
      this.useSheets([{ name: 'Pasted cells', rows: parseDelimited(this.pasteText) }], 'pasted cells');
    } catch (err) {
      this.error = (err as Error).message;
    }
  }

  private useSheets(sheets: SheetData[], name: string): void {
    this.sheets = sheets;
    this.fileName = name;
    this.selectSheet(bestSheet(sheets));
    this.step = 'match';
  }

  async downloadTemplate(format: 'xlsx' | 'csv'): Promise<void> {
    if (this.busy) return;
    this.busy = 'template';
    this.error = '';
    try {
      if (format === 'xlsx') download(await buildTemplate(this.all), 'tracking-import-template.xlsx', MIME.xlsx);
      else download(buildCsv(this.all, ['ticketNumber', ...this.fields.map(f => f.key)]), 'tracking-import-template.csv', MIME.csv);
    } catch {
      this.error = 'The template could not be created. Check your connection and try again.';
    } finally {
      this.busy = '';
      this.cdr.markForCheck();
    }
  }

  // ─── Step 2: columns ─────────────────────────────────────────────────────

  selectSheet(index: number): void {
    this.sheetIndex = index;
    this.setHeaderRow(findHeaderRow(this.sheets[index].rows));
  }

  setHeaderRow(row: number): void {
    const rows = this.sheet?.rows ?? [];
    this.headerRow = Math.min(Math.max(0, Math.floor(Number(row)) || 0), Math.max(0, rows.length - 1));
    const width = rows.slice(this.headerRow, this.headerRow + 50).reduce((w, r) => Math.max(w, r.length), 0);
    const head = rows[this.headerRow] ?? [];
    this.headers = Array.from({ length: width }, (_, i) => String(head[i] ?? '').trim() || `Column ${i + 1}`);
    this.mapping = autoMap(head);
    this.dataRowCount = rows.filter((r, i) => i > this.headerRow && r.some(c => String(c ?? '').trim())).length;
    this.error = '';
  }

  /** First value under a matched column, so a wrong match is easy to spot. */
  sample(key: MapKey): string {
    const col = this.mapping[key];
    if (col < 0) return '';
    const probe = { ...autoMap([]), ticketNumber: 0, [key]: col } as Mapping;
    const rows = (this.sheet?.rows ?? []).slice(this.headerRow + 1, this.headerRow + 200);
    const cells = rows.find(r => String(r[col] ?? '').trim());
    if (!cells) return 'Empty column';
    if (key === 'ticketNumber') return String(cells[col]).trim();
    const value = readRows([[], cells], 0, probe)[0]?.values[key];
    return value === undefined ? String(cells[col]).slice(0, 40) : this.show(key, value).slice(0, 40);
  }

  // ─── Step 3: review ──────────────────────────────────────────────────────

  async preview(): Promise<void> {
    if (this.busy || !this.sheet) return;
    this.error = '';
    const parsed = readRows(this.sheet.rows, this.headerRow, this.mapping);
    if (!parsed.length) { this.error = 'There are no rows below the heading row.'; return; }
    if (parsed.length > MAX_IMPORT_ROWS) {
      this.error = `This file has ${parsed.length.toLocaleString('en-IN')} rows. Import up to ${MAX_IMPORT_ROWS.toLocaleString('en-IN')} at a time.`;
      return;
    }

    this.busy = 'preview';
    this.progress = 0;
    const good = parsed.filter(r => !r.error);
    const byRow = new Map<number, ImportResult>();
    try {
      let sent = 0;
      for (const part of chunkRows(good.map(({ row, ticketNumber, values }) => ({ row, ticketNumber, values })))) {
        const results = await firstValueFrom(this.svc.importTracking(part, { dryRun: true, fileName: this.fileName }).pipe(takeUntil(this.destroy$)));
        results.forEach(r => byRow.set(r.row, r));
        sent += part.length;
        this.progress = Math.round((sent / good.length) * 100);
        this.cdr.markForCheck();
      }
      this.rows = parsed.map(source => {
        const base: ImportResult = byRow.get(source.row) ?? {
          row: source.row, ticketNumber: source.ticketNumber, quoteId: '', customerName: '', status: 'error', changes: [],
          message: source.error || 'The server did not check this row. Preview the file again.',
        };
        return { ...base, source, include: base.status === 'update' };
      });
      this.countRows();
      // Open on what matters: problems and changes, not a wall of unchanged rows.
      this.filter = this.counts.update ? 'update' : this.counts.error ? 'error' : 'all';
      this.shown = PAGE;
      this.step = 'review';
    } catch (err) {
      this.error = describeHttpError(err, 'The file could not be checked.');
    } finally {
      this.busy = '';
      this.cdr.markForCheck();
    }
  }

  private countRows(): void {
    const n = (s: string) => this.rows.filter(r => r.status === s).length;
    this.counts = { all: this.rows.length, update: n('update'), unchanged: n('unchanged'), error: n('error') };
  }

  setFilter(f: RowFilter): void { this.filter = f; this.shown = PAGE; }

  toggleAll(on: boolean): void {
    this.rows.forEach(r => { if (r.status === 'update') r.include = on; });
  }

  downloadProblems(rows: ReviewRow[]): void {
    download(buildProblemCsv(rows), 'tracking-import-problems.csv', MIME.csv);
  }

  get problemRows(): ReviewRow[] { return this.rows.filter(r => r.status === 'error'); }

  // ─── Step 4: import ──────────────────────────────────────────────────────

  async apply(): Promise<void> {
    if (this.busy) return;
    const chosen = this.rows.filter(r => r.status === 'update' && r.include);
    if (!chosen.length) return;
    this.busy = 'import';
    this.progress = 0;
    this.error = '';
    this.updatedCount = 0;
    this.failedRows = [];

    const byRow = new Map(chosen.map(r => [r.row, r]));
    const parts = chunkRows(chosen.map(r => ({
      row: r.row, ticketNumber: r.ticketNumber, values: r.source.values,
      expected: r.changes.map(({ field, from }) => ({ field, from })),
    })));
    let sent = 0;
    let stopped = '';
    for (const part of parts) {
      if (!stopped) {
        try {
          const results = await firstValueFrom(this.svc.importTracking(part, { dryRun: false, fileName: this.fileName }));
          for (const r of results) {
            const row = byRow.get(r.row)!;
            // "unchanged" = someone already made the same change; nothing is wrong.
            if (r.status === 'updated') this.updatedCount++;
            else if (r.status === 'error') this.failedRows.push({ ...row, message: r.message });
          }
        } catch (err) {
          stopped = describeHttpError(err, 'The connection was lost.');
        }
      }
      // A failed request may still have saved some rows, so don't claim it didn't.
      if (stopped) {
        this.failedRows.push(...part.map(p => ({ ...byRow.get(p.row)!, message: `Not confirmed: ${stopped} Import the file again; rows already saved will show as "No change".` })));
      }
      sent += part.length;
      this.progress = Math.round((sent / chosen.length) * 100);
      this.cdr.markForCheck();
    }
    this.busy = '';
    this.step = 'done';
    if (this.updatedCount || stopped) this.imported.emit();
    this.cdr.markForCheck();
  }

  // ─── Navigation / display ────────────────────────────────────────────────

  back(): void {
    this.error = '';
    this.step = this.step === 'review' ? 'match' : 'file';
  }

  restart(): void {
    this.step = 'file';
    this.sheets = [];
    this.rows = [];
    this.pasteText = '';
    this.pasteOpen = false;
    this.error = '';
  }

  label(c: ImportChange): string { return FIELD_LABELS[c.field] ?? c.field; }

  show(field: ImportField, v: string | number): string {
    if (v === '' || v === null || v === undefined) return 'Empty';
    if (field === 'paidAmount') return '₹' + Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 });
    if (field === 'paidAt') return formatDay(String(v));
    if (field === 'paymentStatus') return (PAY_STATUS_LABELS as Record<string, string>)[v] ?? String(v);
    return String(v);
  }

  trackRow = (_: number, r: ReviewRow) => r.row;
}
