import { ChangeDetectionStrategy, ChangeDetectorRef, Component, EventEmitter, Input, OnInit, Output, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { A11yModule } from '@angular/cdk/a11y';
import type { TrackingRecord } from '../services/tracking';
import {
  COLUMNS, ColumnDef, ColumnKey, ExportFormat, MIME,
  buildCsv, buildJson, buildPrintHtml, buildWorkbook, download, printHtml, toLocalDay,
} from './tracking-io';

@Component({
  selector: 'app-tracking-export',
  standalone: true,
  imports: [CommonModule, FormsModule, A11yModule],
  templateUrl: './tracking-export.html',
  styleUrls: ['./tracking-io.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(document:keydown.escape)': 'closed.emit()' },
})
export class TrackingExport implements OnInit {
  /** What the table currently shows (filters, search and sorting applied). */
  @Input({ required: true }) filtered: TrackingRecord[] = [];
  @Input({ required: true }) all: TrackingRecord[] = [];
  @Output() closed = new EventEmitter<void>();
  /** Message for the page's toast after a successful export. */
  @Output() done = new EventEmitter<string>();

  private readonly cdr = inject(ChangeDetectorRef);

  readonly formats: { value: ExportFormat; name: string; hint: string }[] = [
    { value: 'xlsx', name: 'Excel', hint: 'Best for editing and importing back (.xlsx)' },
    { value: 'csv', name: 'CSV', hint: 'Opens in any spreadsheet or accounting tool' },
    { value: 'pdf', name: 'PDF', hint: 'For sharing or printing, with totals' },
    { value: 'ods', name: 'OpenDocument', hint: 'For LibreOffice and Google Sheets (.ods)' },
    { value: 'json', name: 'JSON', hint: 'For developers and other software' },
  ];
  readonly groups = (['Quote', 'Customer', 'Payment', 'Notes'] as const)
    .map(name => ({ name, columns: COLUMNS.filter(c => c.group === name) }));

  format: ExportFormat = 'xlsx';
  scope: 'filtered' | 'all' = 'filtered';
  selected = new Set<ColumnKey>(COLUMNS.filter(c => !c.optional).map(c => c.key));
  fileName = `tracking-${toLocalDay(new Date().toISOString())}`;
  busy = false;
  error = '';

  ngOnInit(): void {
    // Nothing matches the filters: exporting the full list is the useful default.
    if (!this.filtered.length) this.scope = 'all';
  }

  get records(): TrackingRecord[] { return this.scope === 'all' ? this.all : this.filtered; }
  get isFiltered(): boolean { return this.filtered.length !== this.all.length; }
  get allSelected(): boolean { return this.selected.size === COLUMNS.length; }
  /** Without the quote number a file cannot be matched back to quotes. */
  get cannotReimport(): boolean { return this.format !== 'pdf' && !this.selected.has('ticketNumber'); }

  toggle(c: ColumnDef): void {
    if (!this.selected.delete(c.key)) this.selected.add(c.key);
  }

  toggleAll(): void {
    this.selected = new Set(this.allSelected ? ['ticketNumber' as ColumnKey] : COLUMNS.map(c => c.key));
  }

  async run(): Promise<void> {
    if (this.busy || !this.records.length || !this.selected.size) return;
    this.busy = true;
    this.error = '';
    const records = this.records;
    const keys = [...this.selected];
    const name = this.fileName.trim().replace(/[\\/:*?"<>|]+/g, '-') || 'tracking';
    const scope = this.scope === 'filtered' && this.isFiltered ? 'Current view (filters applied)' : 'All quotes';
    try {
      if (this.format === 'pdf') printHtml(buildPrintHtml(records, keys, name, scope));
      else {
        const data = this.format === 'csv' ? buildCsv(records, keys)
          : this.format === 'json' ? buildJson(records, keys)
          : await buildWorkbook(records, keys, this.format, scope);
        download(data, `${name}.${this.format}`, MIME[this.format]);
        this.done.emit(`${records.length} quote${records.length === 1 ? '' : 's'} exported to ${name}.${this.format}`);
      }
      this.closed.emit();
    } catch {
      this.error = 'The file could not be created. Check your connection and try again.';
    } finally {
      this.busy = false;
      this.cdr.markForCheck();
    }
  }
}
