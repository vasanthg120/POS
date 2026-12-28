import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';

import { MarginCalculator } from './margin-calculator';

describe('MarginCalculator', () => {
  let component: MarginCalculator;
  let fixture: ComponentFixture<MarginCalculator>;
  let http: HttpTestingController;
  const el = () => fixture.nativeElement as HTMLElement;

  /** Lets ngModel write to the inputs. (whenStable would also wait for the autosave debounce.) */
  const settle = async () => { await Promise.resolve(); fixture.detectChanges(); };
  const type = async (id: string, value: string) => {
    const input = el().querySelector<HTMLInputElement>(`#${id}`)!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    await settle();
  };
  /** Text of the summary card with this name. */
  const card = (name: string) => [...el().querySelectorAll('.metric')]
    .find(m => m.querySelector('.metric-name')!.textContent!.trim().startsWith(name))!
    .querySelector('.metric-value')!.textContent!.trim();

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [MarginCalculator],
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(MarginCalculator);
    component = fixture.componentInstance;
    fixture.detectChanges();
    await settle();
    for (const [id, v] of [['mc-qty', '10'], ['mc-cost', '100'], ['mc-print', '20'], ['mc-setup', '500'], ['mc-ship', '200'], ['mc-price', '200']]) await type(id, v);
  });

  it('shows product and order results separately', () => {
    expect(card('Total order cost')).toBe('₹1,900.00');
    expect(card('Fully loaded cost per unit')).toBe('₹190.00');
    expect(card('Total revenue')).toBe('₹2,700.00');
    expect(card('Product gross profit')).toBe('₹800.00');
    expect(card('Overall order profit')).toBe('₹800.00');
    expect(card('Margin')).toBe('66.7%');
  });

  it('recalculates when the quantity changes, leaving product margin alone', async () => {
    await type('mc-qty', '100');
    expect(card('Fully loaded cost per unit')).toBe('₹127.00');
    expect(card('Margin')).toBe('66.7%');
  });

  it('has one setup field, one shipping field and the 14 result columns', () => {
    const labels = [...el().querySelectorAll('label')].map(l => l.textContent!.toLowerCase());
    expect(labels.filter(l => l.includes('setup')).length).toBe(1);
    expect(labels.filter(l => l.includes('shipping')).length).toBe(1);
    expect(el().querySelectorAll('.data-table input').length).toBe(0);
    const heads = [...el().querySelectorAll('.data-table th:not(.col-actions)')].map(t => t.firstChild!.textContent!.trim());
    expect(heads).toEqual(['Product / Service', 'Qty', 'Unit Cost', 'Print / Unit', 'Product Cost / Unit', 'Setup Cost', 'Shipping Cost',
      'Total Order Cost', 'Fully Loaded Cost / Unit', 'Sell Price / Unit', 'Revenue', 'Order Profit', 'Margin', 'Target Price']);
  });

  it('adds the target margin on top of cost: 100 + 70% = 170, 120 + 70% = 204', async () => {
    await type('mc-target', '70');
    expect(component.selectedResult.targetPrice).toBe(204);
    expect(el().querySelectorAll('.target-box').length).toBe(1);
    for (const id of ['mc-print', 'mc-setup', 'mc-ship']) await type(id, '0');
    expect(component.selectedResult.targetPrice).toBe(170);
    await type('mc-price', '170');
    expect(card('Overall order profit')).toBe('₹700.00');
  });

  it('setup and shipping go on the invoice and leave margin, target price and profit alone', async () => {
    const now = () => [card('Margin'), component.selectedResult.targetPrice, card('Overall order profit')];
    const before = now();
    expect(component.summary.invoiceTotal).toBe(3060);   // 2000 + 18% + 500 + 200
    await type('mc-setup', '5000');
    expect(now()).toEqual(before);
    expect(component.summary.invoiceTotal).toBe(7560);
  });

  it('other job costs and payment fee go on the invoice, not off the profit', async () => {
    component.showAdjustments = true;
    fixture.componentRef.changeDetectorRef.markForCheck();
    fixture.detectChanges();
    await settle();
    await type('mc-other', '150');
    await type('mc-fee', '2');
    expect(card('Overall order profit')).toBe('₹800.00');
    const invoice = el().querySelector('.summary-col .ledger')!.textContent!;
    expect(invoice).toContain('Other job costs');
    expect(invoice).toContain('Payment fee (2%)');
  });

  it('GST is always shown and a job cannot be saved without it', async () => {
    expect(el().querySelector('#mc-gst')).toBeTruthy();
    for (const bad of ['', '0']) {
      await type('mc-gst', bad);
      expect(el().textContent).toContain('GST is required');
      component.saveJob();
    }
    http.expectNone(r => r.method === 'POST');
    await type('mc-gst', '18');
    component.saveJob();
    http.expectOne(r => r.method === 'POST');
  });

  it('refuses an out-of-range target and recovers', async () => {
    await type('mc-target', '-5');
    expect(el().textContent).toContain('Enter a target from 0% to 1000%');
    expect(component.selectedResult.targetPrice).toBeNull();
    await type('mc-target', '100');
    expect(component.selectedResult.targetPrice).toBe(240);
    expect(el().textContent).not.toMatch(/NaN|Infinity/);
  });

  it('duplicating a product does not count its one-time costs twice', () => {
    component.duplicateRow(0);
    expect(component.rows.length).toBe(2);
    expect(component.summary.oneTimeCost).toBe(700);
  });

  it('always keeps a product to edit', () => {
    component.deleteRow(component.rows[0].id);
    expect(component.rows.length).toBe(1);
    expect(component.selected.qty).toBeNull();
  });

  it('opens an older job: target and billed charges kept', () => {
    component.loadJobFromDrawer({ _id: 'j1' } as never);
    http.expectOne(r => r.url.endsWith('/margin-jobs/j1')).flush({
      success: true,
      data: {
        _id: 'j1', status: 'draft', jobName: 'Old', setupCount: 2, setupUnit: 400, shipping: 300, gstRate: 18, targetPct: 50, summary: {},
        rows: [{ item: 'Tee', qty: 10, unitCost: 100, decoUnit: 0, setup: 500, ship: 200, quoteUnit: 180 }],
      },
    });
    fixture.detectChanges();
    expect(component.targetPct).toBe(50);
    expect(component.summary.netProfit).toBe(1200);
    expect(el().textContent).toContain('Charges billed to the client');
  });
});
