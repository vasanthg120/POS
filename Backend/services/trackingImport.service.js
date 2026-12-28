'use strict';

/**
 * services/trackingImport.service.js
 *
 * Bulk update of tracking records from an imported file. Quotes themselves
 * come from the CRM, so an import only ever updates existing quotes.
 *
 * planRow() works out what one file row would change. The preview (dry run)
 * and the real import both use it, so what the user confirms is what is saved.
 * Blank cells never reach it: "blank" means "leave as it is".
 */

const QuoteTracking = require('../models/quote.tracking');
const logger = require('../utils/logger');
const { fetchMergedQuotes, round2 } = require('./quoteTracking.service');
const { trackingProblem } = require('../utils/trackingValidation');

const MAX_ROWS = 200;          // per request; the browser sends larger files in parts
const WRITE_BATCH = 20;
const TEXT_FIELDS = ['bankTransferRef', 'bankTransferNotes', 'notes'];
const PAID_STATES = ['paid', 'partially_paid'];

const LABELS = {
  quotationStatus: 'Stage', paymentStatus: 'Payment status', paidAmount: 'Paid amount',
  paymentMethod: 'Method', paidAt: 'Payment date', bankTransferRef: 'Reference',
  bankTransferNotes: 'Transfer notes', notes: 'Notes',
};
const STATUS_LABELS = {
  pending: 'Pending', paid: 'Paid', failed: 'Failed', partially_paid: 'Partially paid', refunded: 'Refunded',
};

const inr = (n) => `₹${Number(n).toLocaleString('en-IN')}`;
const text = (v) => String(v ?? '').replace(/\r\n?/g, '\n').trim();
const sameMethod = (a, b) => {
  const k = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return k(a) === k(b);
};

/** Calendar day (YYYY-MM-DD) of a stored timestamp as the user sees it. */
const localDay = (value, tzOffset = 0) => {
  if (!value) return '';
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? '' : new Date(t - tzOffset * 60_000).toISOString().slice(0, 10);
};

/** Date-only input → a time that falls on that same day in India, UTC and nearby zones. */
const dayToDate = (day) => new Date(Math.min(Date.parse(`${day}T12:00:00.000Z`), Math.max(Date.now(), Date.parse(`${day}T00:00:00.000Z`))));

const currentValues = (q, tzOffset) => ({
  quotationStatus: q.quotationStatus,
  paymentStatus: q.paymentStatus,
  paidAmount: round2(Number(q.paidAmount) || 0),
  paymentMethod: q.paymentMethod || '',
  paidAt: localDay(q.paidAt, tzOffset),
  bankTransferRef: text(q.bankTransferRef),
  bankTransferNotes: text(q.bankTransferNotes),
  notes: text(q.notes),
});

/**
 * What a file row changes on one quote.
 * @returns {{ error: string } | { changes: Array, next: object, instalment: object|null }}
 *   `changes[].auto` marks values worked out by the system (e.g. the paid
 *   amount when only the status was changed to Paid).
 */
const planRow = (quote, input = {}, tzOffset = 0) => {
  const cur = currentValues(quote, tzOffset);
  const want = {};

  for (const key of Object.keys(LABELS)) {
    const raw = input[key];
    if (raw === undefined || raw === null || raw === '') continue;
    if (typeof raw !== 'string' && typeof raw !== 'number') return { error: `${LABELS[key]} is not a valid value.` };

    if (key === 'paidAmount') {
      const n = typeof raw === 'number' ? raw : Number(raw);
      if (!Number.isFinite(n) || n < 0) return { error: 'Paid amount must be a number, 0 or more.' };
      if (round2(n) !== cur.paidAmount) want.paidAmount = round2(n);
    } else if (key === 'paidAt') {
      const day = String(raw);
      const t = Date.parse(`${day}T00:00:00.000Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== day) {
        return { error: 'Payment date is not a valid date.' };
      }
      if (day !== cur.paidAt) want.paidAt = day;
    } else if (key === 'paymentMethod') {
      if (!sameMethod(raw, cur.paymentMethod)) want.paymentMethod = text(raw);
    } else {
      const v = text(raw);
      if (v && v !== cur[key]) want[key] = v;
    }
  }

  const problem = trackingProblem({
    ...want,
    // "Partially paid needs an amount" is checked below against the stored amount.
    paidAmount: undefined,
  });
  if (problem) return { error: problem };

  const next = { ...want };
  const auto = new Set();
  const derive = (key, value) => {
    if (value === cur[key]) delete next[key];
    else { next[key] = value; if (want[key] === undefined) auto.add(key); }
  };

  const total = round2(Number(quote.amount) || 0);
  const instalments = Array.isArray(quote.manualPayments) ? quote.manualPayments.length : 0;
  const statusChanged = want.paymentStatus !== undefined;
  const amountChanged = want.paidAmount !== undefined;
  const paymentTouched = statusChanged || amountChanged || want.paidAt !== undefined || want.paymentMethod !== undefined;
  let instalment = null;

  if (paymentTouched && quote._paymentId) {
    return { error: 'This quote was paid online through Razorpay, so its payment details cannot be changed by import.' };
  }

  if (statusChanged || amountChanged) {
    let amount = amountChanged ? want.paidAmount : cur.paidAmount;
    let status = want.paymentStatus;

    if (amountChanged && total > 0) {
      if (amount > total + 0.01) return { error: `Paid amount ${inr(amount)} is more than the quote total ${inr(total)}.` };
      if (Math.abs(amount - total) <= 0.01) amount = total;
    }

    if (!statusChanged) {
      status = amount <= 0 ? 'pending' : (total > 0 && amount >= total ? 'paid' : 'partially_paid');
    } else if (status === 'paid') {
      if (amountChanged && amount < total) {
        return { error: `Status is Paid but the paid amount ${inr(amount)} is less than the quote total ${inr(total)}. Use "Partially paid" or correct the amount.` };
      }
      if (!amountChanged) amount = total;
    } else if (status === 'partially_paid') {
      if (amount <= 0) return { error: 'Partially paid needs a paid amount greater than 0.' };
      if (total > 0 && amount >= total) {
        return { error: `Status is Partially paid but the paid amount covers the full total ${inr(total)}. Use "Paid" or correct the amount.` };
      }
    } else {
      if (amountChanged && amount > 0) {
        return { error: `Status is ${STATUS_LABELS[status]} but a paid amount of ${inr(amount)} is given. Use "Paid" or "Partially paid", or set the amount to 0.` };
      }
      amount = 0;
    }

    if (instalments) {
      const added = round2(amount - cur.paidAmount);
      if (added < 0) {
        return { error: `This quote has ${instalments} separately recorded payment${instalments > 1 ? 's' : ''}, so an import cannot reduce the paid amount.` };
      }
      if (added > 0) instalment = { amount: added };
    }

    derive('paymentStatus', status);
    derive('paidAmount', amount);
    if (PAID_STATES.includes(status)) {
      // A further instalment without its own date was paid now, not on the earlier date.
      derive('paidAt', want.paidAt ?? ((!instalment && cur.paidAt) || localDay(Date.now(), tzOffset)));
    } else {
      if (want.paidAt) return { error: `A payment date only applies to Paid or Partially paid quotes, not ${STATUS_LABELS[status]}.` };
      derive('paidAt', '');
    }
  } else if (want.paidAt !== undefined || want.paymentMethod !== undefined) {
    if (instalments) {
      return { error: 'The date and method of separately recorded payments cannot be changed by import.' };
    }
    if (want.paidAt && !PAID_STATES.includes(cur.paymentStatus)) {
      return { error: `A payment date only applies to Paid or Partially paid quotes, not ${STATUS_LABELS[cur.paymentStatus] ?? cur.paymentStatus}.` };
    }
  }

  const changes = Object.keys(LABELS)
    .filter(k => next[k] !== undefined)
    .map(k => ({ field: k, from: cur[k], to: next[k], auto: auto.has(k) }));

  return { changes, next, instalment, cur };
};

const show = (field, v) => {
  if (v === '' || v === null || v === undefined) return '—';
  if (field === 'paidAmount') return inr(v);
  if (field === 'paymentStatus') return STATUS_LABELS[v] ?? v;
  return String(v);
};

const timelineEntry = (changes, fileName) => {
  const parts = changes.map(c => (TEXT_FIELDS.includes(c.field)
    ? `${LABELS[c.field]} updated`
    : `${LABELS[c.field]}: ${show(c.field, c.from)} → ${show(c.field, c.to)}`));
  const has = (...keys) => changes.some(c => keys.includes(c.field));
  return {
    event: `Imported${fileName ? ` from ${fileName}` : ''} · ${parts.join(' · ')}`.slice(0, 500),
    by: 'Admin · Import',
    type: has('paymentStatus', 'paidAmount', 'paidAt', 'paymentMethod') ? 'payment' : has('quotationStatus') ? 'status' : 'note',
  };
};

const CONFLICT = 'This quote was changed by someone else after the preview. Preview the file again.';

/** Saves one planned row. Returns null, or the reason it was not saved. */
const saveRow = async (tenantId, quote, plan, { userId, fileName }) => {
  const { next, cur, changes, instalment } = plan;
  const set = { ...next, _adminOverride: true, updatedBy: userId };
  if ('paidAt' in set) set.paidAt = set.paidAt ? dayToDate(set.paidAt) : null;

  const push = { timeline: timelineEntry(changes, fileName) };
  if (instalment) {
    push.manualPayments = {
      amount: instalment.amount,
      method: next.paymentMethod || cur.paymentMethod || 'Other',
      referenceNumber: next.bankTransferRef ?? '',
      paymentDate: set.paidAt ?? new Date(),
      notes: next.bankTransferNotes ?? '',
      recordedBy: userId,
    };
  }

  const quoteId = String(quote.quoteId);
  if (quote.trackingUpdatedAt) {
    // Matching on updatedAt means a change made since this quote was read is
    // never overwritten.
    const r = await QuoteTracking.updateOne(
      { tenantId, quoteId, updatedAt: quote.trackingUpdatedAt },
      { $set: set, $push: push },
      { runValidators: true },
    );
    return r.matchedCount ? null : CONFLICT;
  }

  // First tracking record for this quote: keep the values the page was showing
  // (derived from the CRM) instead of the schema defaults, so importing a note
  // doesn't also reset the stage. A detected Razorpay payment is not copied;
  // it keeps being detected.
  const base = {
    quotationStatus: quote.quotationStatus,
    notes: quote.notes ?? '',
    ...(quote._paymentId ? {} : { paymentStatus: quote.paymentStatus }),
  };
  try {
    await QuoteTracking.create({
      tenantId, quoteId, ...base, ...set,
      timeline: [push.timeline],
      manualPayments: push.manualPayments ? [push.manualPayments] : [],
    });
    return null;
  } catch (err) {
    if (err?.code === 11000) return CONFLICT;
    throw err;
  }
};

/** The preview's "before" values must still be true when the import is confirmed. */
const matchesPreview = (changes, expected) => {
  if (!Array.isArray(expected)) return false;
  const before = new Map(expected.map(e => [e?.field, e?.from]));
  return before.size === changes.length
    && changes.every(c => before.has(c.field) && before.get(c.field) === c.from);
};

/**
 * @param rows  [{ row, ticketNumber, values, expected? }]
 * @returns one result per input row, in order:
 *   { row, ticketNumber, quoteId, customerName, status, message, changes }
 *   status: update | unchanged | error   (dry run)
 *           updated | unchanged | error  (import)
 */
const runImport = async ({ tenant, apiKey, rows, dryRun, tzOffset = 0, fileName = '', userId }) => {
  const quotes = await fetchMergedQuotes(tenant, apiKey);
  const byNumber = new Map();
  const byId = new Map();
  for (const q of quotes) {
    byId.set(String(q.quoteId), q);
    const n = String(q.quoteNumber).trim().toLowerCase();
    byNumber.set(n, [...(byNumber.get(n) ?? []), q]);
  }

  const seen = new Set();
  const results = [];
  const writes = [];

  for (const r of rows) {
    const ticketNumber = String(r?.ticketNumber ?? '').trim();
    const out = { row: r?.row, ticketNumber, quoteId: '', customerName: '', status: 'error', message: '', changes: [] };
    results.push(out);

    if (!ticketNumber) { out.message = 'Quote number is missing.'; continue; }
    const matches = byNumber.get(ticketNumber.toLowerCase())
      ?? (byId.has(ticketNumber) ? [byId.get(ticketNumber)] : []);
    if (!matches.length) { out.message = `No quote with number ${ticketNumber} was found in Tracking.`; continue; }
    if (matches.length > 1) { out.message = `More than one quote has the number ${ticketNumber}. Update it from its own panel.`; continue; }

    const quote = matches[0];
    out.quoteId = String(quote.quoteId);
    out.customerName = quote.customerName ?? '';
    if (seen.has(out.quoteId)) { out.message = 'This quote appears more than once in the file.'; continue; }
    seen.add(out.quoteId);

    const plan = planRow(quote, r.values && typeof r.values === 'object' ? r.values : {}, tzOffset);
    if (plan.error) { out.message = plan.error; continue; }
    out.changes = plan.changes;
    if (!plan.changes.length) { out.status = 'unchanged'; continue; }
    if (dryRun) { out.status = 'update'; continue; }
    if (!matchesPreview(plan.changes, r.expected)) { out.message = CONFLICT; continue; }
    writes.push({ out, quote, plan });
  }

  for (let i = 0; i < writes.length; i += WRITE_BATCH) {
    await Promise.all(writes.slice(i, i + WRITE_BATCH).map(async ({ out, quote, plan }) => {
      try {
        const reason = await saveRow(tenant._id, quote, plan, { userId, fileName });
        if (reason) out.message = reason;
        else out.status = 'updated';
      } catch (err) {
        logger.error(`[Tracking import] quote ${out.quoteId}: ${err.message}`);
        out.message = 'This row could not be saved. Try importing it again.';
      }
    }));
  }

  return results;
};

module.exports = { MAX_ROWS, planRow, runImport };
