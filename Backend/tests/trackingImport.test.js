'use strict';

/**
 * Tracking bulk import: the change rules (planRow), saving against a real
 * MongoDB (TEST_MONGODB_URI, must end in "_test"), and the HTTP endpoint.
 */

jest.mock('../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/crmSync.service', () => ({
  getSyncedQuotes: jest.fn(), getSyncStatus: jest.fn(), findSyncedQuote: jest.fn(),
}));
const mockUser = { value: null };
jest.mock('../middleware/auth', () => ({ protect: (req, _res, next) => { req.user = mockUser.value; next(); } }));

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || 'test-encryption-key-0123456789abcdef';

const express = require('express');
const mongoose = require('mongoose');
const QuoteTracking = require('../models/quote.tracking');
const Tenant = require('../models/tenant');
const crmSync = require('../services/crmSync.service');
const { planRow, runImport } = require('../services/trackingImport.service');

const TEST_URI = process.env.TEST_MONGODB_URI || 'mongodb://127.0.0.1:27017/FP_tracking_import_test';
const IST = -330;
const today = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

/* ── Rules ───────────────────────────────────────────────────────────────── */

describe('planRow', () => {
  const quote = (over = {}) => ({
    quoteId: 'q1', amount: 1000, quotationStatus: 'Created', paymentStatus: 'pending', paymentMethod: '',
    paidAmount: 0, paidAt: null, bankTransferRef: '', bankTransferNotes: '', notes: '', manualPayments: [], _paymentId: null, ...over,
  });
  const to = (plan) => Object.fromEntries((plan.changes ?? []).map(c => [c.field, c.to]));

  test('ignores blanks and values that are already the same', () => {
    const q = quote({ paymentStatus: 'paid', paidAmount: 1000, paidAt: '2026-12-19T20:00:00Z', paymentMethod: 'bank_transfer', notes: 'a\r\nb ' });
    // 19 Dec 20:00 UTC is 20 Dec in India, which is what the export shows.
    expect(planRow(q, { notes: 'a\nb', quotationStatus: '', paidAt: '2026-12-20', paymentMethod: 'Bank Transfer', paidAmount: 1000, paymentStatus: 'paid' }, IST).changes).toEqual([]);
  });

  test('Paid fills in the full amount and today, marked as automatic', () => {
    const plan = planRow(quote(), { paymentStatus: 'paid', paidAmount: 0 }, IST);
    expect(to(plan)).toEqual({ paymentStatus: 'paid', paidAmount: 1000, paidAt: today() });
    expect(plan.changes.filter(c => c.auto).map(c => c.field)).toEqual(['paidAmount', 'paidAt']);
  });

  test('an amount on its own decides the status', () => {
    expect(to(planRow(quote(), { paidAmount: 400, paidAt: '2026-12-01' }))).toEqual({ paymentStatus: 'partially_paid', paidAmount: 400, paidAt: '2026-12-01' });
    expect(to(planRow(quote(), { paidAmount: '1000' }, IST)).paymentStatus).toBe('paid');
    expect(to(planRow(quote({ paymentStatus: 'paid', paidAmount: 1000, paidAt: '2026-12-01T00:00:00Z' }), { paidAmount: 0, paymentStatus: 'paid' })))
      .toEqual({ paymentStatus: 'pending', paidAmount: 0, paidAt: '' });
  });

  test.each([
    [{ paidAmount: 1500 }, /more than the quote total/],
    [{ paidAmount: -1 }, /0 or more/],
    [{ paymentStatus: 'paid', paidAmount: 400 }, /less than the quote total/],
    [{ paymentStatus: 'partially_paid' }, /greater than 0/],
    [{ paymentStatus: 'partially_paid', paidAmount: 1000 }, /covers the full total/],
    [{ paymentStatus: 'failed', paidAmount: 10 }, /Status is Failed/],
    [{ paymentStatus: 'nope' }, /valid payment status/],
    [{ quotationStatus: 'nope' }, /valid quotation stage/],
    [{ paidAt: '2026-12-01' }, /only applies to Paid/],
    [{ paymentStatus: 'paid', paidAt: '2026-02-30' }, /not a valid date/],
    [{ paymentStatus: 'paid', paidAt: '2090-01-01' }, /future/],
    [{ notes: 'x'.repeat(2001) }, /2000/],
    [{ notes: { $gt: '' } }, /not a valid value/],
  ])('refuses %j', (input, message) => {
    expect(planRow(quote(), input).error).toMatch(message);
  });

  test('payments made online are protected; other fields are not', () => {
    const q = quote({ paymentStatus: 'paid', paidAmount: 1000, _paymentId: 'pay_1' });
    expect(planRow(q, { paymentStatus: 'refunded' }).error).toMatch(/Razorpay/);
    expect(to(planRow(q, { quotationStatus: 'Delivered', paidAmount: 1000 }))).toEqual({ quotationStatus: 'Delivered' });
  });

  test('separately recorded payments can grow but not shrink', () => {
    const q = quote({ paymentStatus: 'partially_paid', paidAmount: 300, paidAt: '2026-11-01T06:00:00Z', manualPayments: [{ amount: 300 }] });
    const plan = planRow(q, { paymentStatus: 'paid' }, IST);
    expect(plan.instalment).toEqual({ amount: 700 });
    expect(plan.next.paidAt).toBe(today());
    expect(planRow(q, { paidAmount: 100 }).error).toMatch(/cannot reduce/);
    expect(planRow(q, { paidAt: '2026-11-02' }).error).toMatch(/cannot be changed/);
  });
});

/* ── Saving + endpoint ───────────────────────────────────────────────────── */

describe('import', () => {
  const tenant = { _id: new mongoose.Types.ObjectId() };
  const userId = String(new mongoose.Types.ObjectId());
  const crmQuote = (n, over = {}) => ({
    _id: `q${n}`, ticket_number: 1000 + n, quote_name: `Quote ${n}`, quote_status: 'published', quote_amount: 1000,
    client_approval_status: 'awaiting_response', notes: 'CRM note', client_details: { name: `Customer ${n}` },
    expiration_date: new Date(Date.now() + 5 * 86_400_000).toISOString(), ...over,
  });
  const run = (rows, dryRun, over = {}) => runImport({ tenant, apiKey: 'k', rows, dryRun, tzOffset: IST, fileName: 'dec.xlsx', userId, ...over });
  /** Preview, then confirm exactly what was previewed. */
  const importRows = async (rows) => {
    const preview = await run(rows, true);
    return run(rows.map((r, i) => ({ ...r, expected: preview[i].changes })), false);
  };
  const saved = (id) => QuoteTracking.findOne({ tenantId: tenant._id, quoteId: id }).lean();

  let server;
  let base;

  beforeAll(async () => {
    const dbName = new URL(TEST_URI.replace(/^mongodb(\+srv)?:/, 'http:')).pathname.slice(1);
    if (!dbName.endsWith('_test')) throw new Error(`Refusing to run import tests against "${dbName}" — use a *_test database.`);
    await mongoose.connect(TEST_URI, { serverSelectionTimeoutMS: 4000 });
    await QuoteTracking.deleteMany({});
    await QuoteTracking.syncIndexes();

    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use('/tenant/quotes', require('../routes/crm.quotes.routes'));
    await new Promise(r => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}/tenant/quotes/import-tracking`;
  });
  afterAll(async () => {
    await new Promise(r => server.close(r));
    await QuoteTracking.deleteMany({});
    await mongoose.disconnect();
  });
  beforeEach(async () => {
    await QuoteTracking.deleteMany({});
    crmSync.getSyncedQuotes.mockResolvedValue({ quotes: [1, 2, 3].map(n => crmQuote(n)) });
  });

  test('a preview saves nothing', async () => {
    const [r] = await run([{ row: 2, ticketNumber: '1001', values: { quotationStatus: 'Delivered' } }], true);
    expect(r).toMatchObject({ row: 2, status: 'update', quoteId: 'q1', customerName: 'Customer 1' });
    expect(await QuoteTracking.countDocuments()).toBe(0);
  });

  test('the first change to a quote keeps the stage and notes shown on the page', async () => {
    const [r] = await importRows([{ row: 2, ticketNumber: '1001', values: { bankTransferRef: 'UTR1' } }]);
    expect(r.status).toBe('updated');
    expect(await saved('q1')).toMatchObject({
      bankTransferRef: 'UTR1', quotationStatus: 'Awaiting Payment', paymentStatus: 'pending', notes: 'CRM note', _adminOverride: true,
    });
  });

  test('updates existing records, adds an instalment and a timeline entry', async () => {
    await QuoteTracking.create({
      tenantId: tenant._id, quoteId: 'q1', paymentStatus: 'partially_paid', paidAmount: 300, paymentMethod: 'Cash',
      manualPayments: [{ amount: 300, method: 'Cash' }], notes: 'keep',
    });
    const [r] = await importRows([{ row: 2, ticketNumber: '1001', values: { paymentStatus: 'paid', paymentMethod: 'NEFT', bankTransferRef: 'U2', paidAt: '2026-12-05' } }]);
    expect(r.status).toBe('updated');
    const doc = await saved('q1');
    expect(doc).toMatchObject({ paymentStatus: 'paid', paidAmount: 1000, paymentMethod: 'NEFT', notes: 'keep' });
    expect(doc.paidAt.toISOString().slice(0, 10)).toBe('2026-12-05');
    expect(doc.manualPayments.map(p => p.amount)).toEqual([300, 700]);
    expect(doc.manualPayments[1]).toMatchObject({ method: 'NEFT', referenceNumber: 'U2' });
    expect(doc.timeline).toHaveLength(1);
    expect(doc.timeline[0]).toMatchObject({ type: 'payment', by: 'Admin · Import' });
    expect(doc.timeline[0].event).toContain('dec.xlsx');
  });

  test('importing the same file twice changes nothing the second time', async () => {
    const rows = [{ row: 2, ticketNumber: '1001', values: { paymentStatus: 'paid', paidAmount: 0 } }, { row: 3, ticketNumber: '1002', values: { notes: 'Hi' } }];
    expect((await importRows(rows)).map(r => r.status)).toEqual(['updated', 'updated']);
    const again = await run([{ ...rows[0], values: { paymentStatus: 'paid', paidAmount: 1000 } }, rows[1]], true);
    expect(again.map(r => r.status)).toEqual(['unchanged', 'unchanged']);
  });

  test('unknown, repeated and bad rows are reported without stopping the others', async () => {
    const rows = [
      { row: 2, ticketNumber: '9999', values: { notes: 'x' } },
      { row: 3, ticketNumber: '1001', values: { notes: 'x' } },
      { row: 4, ticketNumber: '1001', values: { notes: 'y' } },
      { row: 5, ticketNumber: '1002', values: { paidAmount: 5000 } },
      { row: 6, ticketNumber: '', values: {} },
    ];
    const out = await importRows(rows);
    expect(out.map(r => r.status)).toEqual(['error', 'updated', 'error', 'error', 'error']);
    expect((await saved('q1')).notes).toBe('x');
  });

  test('refuses a row that changed after the preview, or was never previewed', async () => {
    const row = { row: 2, ticketNumber: '1001', values: { paidAmount: 500 } };
    const [preview] = await run([row], true);
    await QuoteTracking.create({ tenantId: tenant._id, quoteId: 'q1', paymentStatus: 'partially_paid', paidAmount: 200, notes: 'CRM note' });
    const [r] = await run([{ ...row, expected: preview.changes }], false);
    expect(r).toMatchObject({ status: 'error', message: expect.stringMatching(/Preview the file again/) });
    expect((await saved('q1')).paidAmount).toBe(200);
    expect((await run([row], false))[0].status).toBe('error');
  });

  test('a detected Razorpay payment stays detectable after a note is imported', async () => {
    const doc = { tenantId: tenant._id, quoteId: 'q1', paymentStatus: 'paid', paidAmount: 1000, _paymentId: 'pay_1' };
    await QuoteTracking.create(doc);
    const out = await importRows([{ row: 2, ticketNumber: '1001', values: { notes: 'ok', paymentStatus: 'paid' } }]);
    expect(out[0].status).toBe('updated');
    expect(await saved('q1')).toMatchObject({ paymentStatus: 'paid', _paymentId: 'pay_1', notes: 'ok' });
  });

  describe('endpoint', () => {
    const post = async (body) => {
      const res = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    const row = { row: 2, ticketNumber: '1001', values: { notes: 'Hello' } };
    beforeEach(() => {
      mockUser.value = { id: String(tenant._id), role: 'tenant' };
      jest.spyOn(Tenant, 'findById').mockReturnValue({
        select: async () => ({ _id: tenant._id, crm: { isConfigured: true }, getCRMKey: () => 'k' }),
      });
    });
    afterEach(() => jest.restoreAllMocks());

    test('previews by default, so a request without dryRun never writes', async () => {
      const r = await post({ rows: [{ ...row, expected: [{ field: 'notes', from: 'CRM note' }] }] });
      expect(r.status).toBe(200);
      expect(r.body.data.results[0].status).toBe('update');
      expect(await QuoteTracking.countDocuments()).toBe(0);
    });

    test('rejects empty and oversized requests', async () => {
      expect((await post({ rows: [] })).status).toBe(422);
      expect((await post({ rows: Array(201).fill(row) })).status).toBe(422);
    });

    test('needs edit permission on Tracking', async () => {
      mockUser.value = { id: String(tenant._id), isSubUser: true, role: 'subuser', permissions: [{ pageKey: 'tracking', actions: ['view'] }], rbacPermissions: [{ pageKey: 'tracking', actions: ['view'] }] };
      const r = await post({ rows: [row], dryRun: false });
      expect(r.status).toBe(403);
    });
  });
});
