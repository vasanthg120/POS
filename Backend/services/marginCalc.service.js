'use strict';

/**
 * services/marginCalc.service.js — Margin calculator engine (server copy).
 *
 * The browser has the same engine (admin/.../margin-calculator/margin-engine.ts)
 * for live results; the server recomputes on every save so stored totals can't
 * drift from the rows. Both run the cases in tests/marginVectors.json — change
 * them together.
 *
 * Every margin is ON COST, the business's definition: cost ₹100 + 70% = ₹170.
 *
 * Setup and shipping are charged to the client at cost: they are in the order's
 * revenue and in its cost, so they never change the profit. Jobs
 * from an earlier version that bill their own setup / shipping amounts keep
 * those instead (never both).
 *
 * GST is charged on the products only (after discount).
 *
 * ── Product level (setup and shipping are NOT included) ────────────────────
 *   product cost/unit    = unit cost + printing cost per unit
 *   product gross profit = (sell price − product cost/unit) × qty
 *   product gross margin = (sell price − product cost/unit) ÷ product cost/unit
 *   target price         = product cost/unit × (1 + target margin)
 *
 * ── Order level (setup and shipping counted once per product record) ───────
 *   total order cost       = product cost/unit × qty + setup + shipping
 *   fully loaded cost/unit = total order cost ÷ qty
 *   order profit           = revenue − total order cost
 *   There is one margin %, the product one.
 *
 * ── Optional job adjustments (all 0 by default) ────────────────────────────
 *   discount      reduces the selling price actually received; target prices
 *                 are grossed up so the target still holds after the discount
 *   other costs   added once to the invoice and to the job's cost
 *   payment fee   % of the GST-inclusive invoice, likewise charged to the client
 *                 and a cost, so neither changes the profit
 *   billed fees   setup / shipping charged to the client on jobs saved by an
 *                 earlier version: extra revenue
 *
 * Percent outputs are fractions (0.35 = 35%). An undefined metric (margin with
 * no price or no cost, cost/unit with no quantity) is null — never NaN, Infinity or a
 * misleading 0. Rounding happens only on output.
 */

/** Margin on cost: poor < 25% ≤ fair < 50% ≤ good < 100% ≤ excellent. */
const HEALTH_MARGIN_BANDS = [0.25, 0.50, 1.00];
const MAX_ROWS = 300;
const ROUNDING_STEPS = [0.01, 1, 5, 10];
const DEFAULT_TARGET_PCT = 50;
const MAX_TARGET_PCT = 1000;
/** Inputs are capped here so no product or sum can overflow to Infinity. */
const MAX_INPUT = 1e12;

/** Finite, non-negative number (anything else → 0). */
const num = (v) => {
  const n = typeof v === 'string' ? Number(v.trim()) : Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_INPUT) : 0;
};

/** A percentage input (e.g. 18 for 18%) → fraction, clamped to 0…max%. */
const pct = (v, max = 100) => Math.min(num(v), max) / 100;

const round2 = (n) => (n === null ? null : Math.round((n + Number.EPSILON) * 100) / 100);
const round4 = (n) => (n === null ? null : Math.round((n + Number.EPSILON) * 10000) / 10000);
const ratio = (a, b) => (b > 0 ? a / b : null);

/** Rounds a price UP to a step (₹0.01, ₹1, ₹5, ₹10). */
const roundUp = (value, step) => {
  if (!(value > 0)) return 0;
  const s = ROUNDING_STEPS.includes(step) ? step : 1;
  // Integer arithmetic in paise avoids 0.1 + 0.2 style errors.
  const paise = Math.round(value * 100 * 1e6) / 1e6;
  const stepPaise = Math.round(s * 100);
  return (Math.ceil(paise / stepPaise - 1e-9) * stepPaise) / 100;
};

/** A usable target margin on cost, in %: 0 to 1000 (100% doubles the cost). */
const isValidTarget = (v) => {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return false;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= MAX_TARGET_PCT;
};

/** Normalised job-level settings. */
const jobSettings = (job = {}) => {
  const target = job.targetPct === undefined ? DEFAULT_TARGET_PCT : job.targetPct;
  return {
    setupCount: num(job.setupCount),
    setupUnit: num(job.setupUnit),
    shipping: num(job.shipping),
    gst: pct(job.gstRate),
    discount: pct(job.discountPct),
    otherCost: num(job.otherCost),
    paymentFee: pct(job.paymentFeePct, 20),
    targetMargin: isValidTarget(target) ? Number(target) / 100 : null,
  };
};

/** Cost plus `margin`, grossed up so it still holds after `discount`. */
const targetPrice = (cost, margin, discount) => (
  cost === null || cost <= 0 || margin === null || discount >= 1 ? null : (cost * (1 + margin)) / (1 - discount)
);

/** One product record, unrounded. */
const calcRow = (row, s, passOneTimeOn) => {
  const r = row ?? {};
  const qty = num(r.qty);
  const setup = num(r.setup);
  const ship = num(r.ship);
  const sellPrice = num(r.quoteUnit);
  const netPrice = sellPrice * (1 - s.discount);

  // Product level
  const productCostPerUnit = num(r.unitCost) + num(r.decoUnit);
  const productCost = productCostPerUnit * qty;
  const grossRevenue = sellPrice * qty;
  const productRevenue = netPrice * qty;
  const productProfit = (netPrice - productCostPerUnit) * qty;

  // Order level
  const oneTimeCost = setup + ship;
  const totalCost = productCost + oneTimeCost;
  const costPerUnit = qty > 0 ? totalCost / qty : null;
  const revenue = productRevenue + (passOneTimeOn ? oneTimeCost : 0);
  const profit = revenue - totalCost;

  let state = 'ok';
  if (qty === 0 && productCostPerUnit === 0 && oneTimeCost === 0 && sellPrice === 0) state = 'empty';
  else if (qty === 0) state = 'no-qty';
  else if (netPrice === 0) state = 'no-price';
  else if (netPrice < productCostPerUnit) state = 'below-cost';
  else if (profit < 0) state = 'loss';

  return {
    qty, setup, ship,
    cog: qty * num(r.unitCost),
    decoCost: qty * num(r.decoUnit),
    productCostPerUnit, productCost, oneTimeCost, totalCost, costPerUnit,
    grossRevenue, productRevenue, revenue, productProfit,
    productMarginPct: netPrice > 0 ? ratio(netPrice - productCostPerUnit, productCostPerUnit) : null,
    profit,
    targetPrice: targetPrice(productCostPerUnit, s.targetMargin, s.discount),
    state,
  };
};

const PCT_FIELDS = new Set(['productMarginPct']);
const RAW_FIELDS = new Set(['qty', 'state']);
const roundRow = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => (
  [k, RAW_FIELDS.has(k) ? v : PCT_FIELDS.has(k) ? round4(v) : round2(v)]
)));

/** Full calculation: { rows, summary, target }, money in paise precision. */
const calculate = (job = {}) => {
  const s = jobSettings(job);
  const setupFees = s.setupCount * s.setupUnit;
  const billedFees = setupFees + s.shipping;
  const passOneTimeOn = billedFees === 0;
  const rows = (Array.isArray(job.rows) ? job.rows.slice(0, MAX_ROWS) : []).map(r => calcRow(r, s, passOneTimeOn));
  const sum = (key) => rows.reduce((acc, r) => acc + r[key], 0);

  const totalQty = sum('qty');
  const productCost = sum('productCost');
  const oneTimeCost = sum('oneTimeCost');
  const lineCost = productCost + oneTimeCost;
  const lineRevenueGross = sum('grossRevenue');
  const discountAmount = lineRevenueGross * s.discount;
  const lineRevenue = lineRevenueGross - discountAmount;
  const lineProfit = lineRevenue - lineCost;
  const productGrossProfit = lineRevenue - productCost;

  const oneTimeCharged = passOneTimeOn ? oneTimeCost : 0;
  // Other costs and the payment fee are charged to the client too. The fee is
  // taken from the whole invoice, itself included, so revenue is grossed up to
  // cover it exactly: R = base + fee × (R + GST)  →  R = (base + fee × GST) ÷ (1 − fee).
  const gstAmount = lineRevenue * s.gst;   // on the products only
  const taxableValue = (lineRevenue + oneTimeCharged + billedFees + s.otherCost + s.paymentFee * gstAmount) / (1 - s.paymentFee);
  const invoiceTotal = taxableValue + gstAmount;
  const paymentFee = invoiceTotal * s.paymentFee;
  const allInCost = lineCost + s.otherCost + paymentFee;
  const netProfit = taxableValue - allInCost;


  const summary = {
    totalQty,
    // Product level
    productCost: round2(productCost),
    productGrossProfit: round2(productGrossProfit),
    productMarginPct: round4(lineRevenue > 0 ? ratio(productGrossProfit, productCost) : null),
    // Order level
    totalSetup: round2(sum('setup')),
    totalShip: round2(sum('ship')),
    oneTimeCost: round2(oneTimeCost),
    otherCost: round2(s.otherCost),
    paymentFee: round2(paymentFee),
    allInCost: round2(allInCost),                                  // total order cost
    loadedCostPerUnit: round2(totalQty > 0 ? allInCost / totalQty : null),
    billedFees: round2(billedFees),
    oneTimeCharged: round2(oneTimeCharged),                        // setup + shipping on the invoice
    taxableValue: round2(taxableValue),                            // total revenue, ex GST
    netProfit: round2(netProfit),                                  // overall order profit
    // Product records only (before other costs, payment fee and billed fees)
    lineCost: round2(lineCost),
    lineRevenueGross: round2(lineRevenueGross),
    discountAmount: round2(discountAmount),
    lineRevenue: round2(lineRevenue),
    lineProfit: round2(lineProfit),
    // Invoice
    setupFees: round2(setupFees),
    shippingFee: round2(s.shipping),
    gstAmount: round2(gstAmount),
    invoiceTotal: round2(invoiceTotal),
    lossRows: rows.filter(r => r.state === 'loss' || r.state === 'below-cost').length,
    unpricedRows: rows.filter(r => r.state === 'no-price').length,

    // Names used by jobs saved before, with their original meaning.
    // marginPct / lineMarginPct are profit ÷ all costs, one-time ones included.
    // totalMarginPct / overallMarginPct are profit ÷ revenue, not margin on cost.
    marginPct: round4(taxableValue > 0 ? ratio(netProfit, allInCost) : null),
    lineMarginPct: round4(lineRevenue > 0 ? ratio(lineProfit, lineCost) : null),
    totalCog: round2(sum('cog')),
    totalDecoCost: round2(sum('decoCost')),
    totalCost: round2(lineCost),
    totalQuote: round2(lineRevenueGross),
    totalMargin: round2(lineProfit),
    totalMarginPct: round4(ratio(lineProfit, lineRevenue)) ?? 0,
    subtotal: round2(lineRevenueGross),
    inclDelivery: round2(lineRevenue + s.shipping),
    setupTotal: round2(setupFees),
    grandTotal: round2(taxableValue),
    profitSubtotal: round2(netProfit),
    incGst: round2(invoiceTotal),
    overallMarginPct: round4(ratio(netProfit, taxableValue)) ?? 0,
  };

  const target = { valid: s.targetMargin !== null, marginPct: s.targetMargin };

  return { rows: rows.map(roundRow), summary, target };
};

/** Health of a margin on cost (a fraction). */
const health = (marginPct) => {
  if (marginPct === null || marginPct === undefined || !Number.isFinite(marginPct)) return 'none';
  if (marginPct < 0) return 'loss';
  if (marginPct < HEALTH_MARGIN_BANDS[0]) return 'poor';
  if (marginPct < HEALTH_MARGIN_BANDS[1]) return 'fair';
  if (marginPct < HEALTH_MARGIN_BANDS[2]) return 'good';
  return 'excellent';
};

module.exports = {
  calculate,
  health,
  roundUp,
  num,
  isValidTarget,
  MAX_ROWS,
  ROUNDING_STEPS,
  HEALTH_MARGIN_BANDS,
  DEFAULT_TARGET_PCT,
  MAX_TARGET_PCT,
};
