'use strict';

/**
 * Validation shared by every way of editing a quote's tracking record:
 * the Tracking drawer (PATCH /:quoteId/track) and the bulk import.
 */

const PAYMENT_STATUSES = ['pending', 'paid', 'failed', 'partially_paid', 'refunded'];
const QUOTATION_STAGES = ['Created', 'In Progress', 'Processing', 'Awaiting Payment',
  'Payment Completed', 'Delivered', 'Closed', 'Cancelled'];
const DAY_MS = 24 * 60 * 60 * 1000;

/** null if OK. A date-only value chosen as "today" passes in any timezone. */
const paymentDateProblem = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const t = new Date(value).getTime();
  if (Number.isNaN(t)) return 'Payment date is not a valid date.';
  if (t > Date.now() + DAY_MS) return 'Payment date cannot be in the future.';
  return null;
};

/** First problem with a set of tracking fields, or null. */
const trackingProblem = (b) => {
  if (b.paymentStatus !== undefined && !PAYMENT_STATUSES.includes(b.paymentStatus)) {
    return 'Choose a valid payment status.';
  }
  if (b.quotationStatus !== undefined && !QUOTATION_STAGES.includes(b.quotationStatus)) {
    return 'Choose a valid quotation stage.';
  }
  if (b.paidAmount !== undefined && b.paidAmount !== null) {
    const n = Number(b.paidAmount);
    if (!Number.isFinite(n) || n < 0) return 'Paid amount must be a number, 0 or more.';
    if (b.paymentStatus === 'partially_paid' && n <= 0) {
      return 'Enter the amount paid so far for a partially paid quotation.';
    }
  }
  const dp = b.paidAt ? paymentDateProblem(b.paidAt) : null;
  if (dp) return dp;
  if (b.paymentMethod && String(b.paymentMethod).length > 50) return 'Payment method must be at most 50 characters.';
  if (b.bankTransferRef && String(b.bankTransferRef).length > 100) return 'Transfer reference must be at most 100 characters.';
  if (b.bankTransferNotes && String(b.bankTransferNotes).length > 500) return 'Transfer notes must be at most 500 characters.';
  if (b.notes && String(b.notes).length > 2000) return 'Notes must be at most 2000 characters.';
  return null;
};

module.exports = { PAYMENT_STATUSES, QUOTATION_STAGES, paymentDateProblem, trackingProblem };
