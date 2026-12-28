/**
 * margin-engine.ts — Margin calculator engine (browser copy, for live results).
 *
 * Mirrors Backend/services/marginCalc.service.js, which recomputes every saved
 * job; both run the cases in Backend/tests/marginVectors.json. Change them
 * together. No UI code here.
 *
 * Every margin is ON COST, the business's definition: cost ₹100 + 70% = ₹170.
 *
 *   Product level (no setup / shipping)
 *     product cost/unit    = unit cost + printing cost per unit
 *     product gross margin = (sell price − product cost/unit) ÷ product cost/unit
 *     target price         = product cost/unit × (1 + target margin)
 *   Order level (setup and shipping counted once per product record)
 *     total order cost       = product cost/unit × qty + setup + shipping
 *     fully loaded cost/unit = total order cost ÷ qty
 *     order profit           = revenue − total order cost
 * There is one margin %, the product one. GST is charged on the products only
 * (after discount).
 *
 * Setup and shipping are charged to the client at cost: they are in the order's
 * revenue and in its cost, so they never change the profit. Jobs
 * from an earlier version that bill their own setup / shipping amounts keep
 * those instead (never both).
 *
 * Optional job adjustments (all 0 by default): a discount lowers the price
 * received, and target prices are grossed up for it; other costs and the
 * payment fee are charged to the client and are costs, so they don't change
 * the profit; billed fees are extra revenue
 * on jobs saved by an earlier version.
 *
 * Percent outputs are fractions (0.35 = 35%). Undefined metrics (no price, no
 * quantity) are null. Rounding happens only on output.
 */

export type RowState = 'ok' | 'empty' | 'no-qty' | 'no-price' | 'below-cost' | 'loss';
export type Health = 'loss' | 'poor' | 'fair' | 'good' | 'excellent' | 'none';
type NumberInput = number | string | null;

export interface RowInput {
  item?: string;
  qty?: NumberInput;
  unitCost?: NumberInput;
  /** Printing / production cost per unit. */
  decoUnit?: NumberInput;
  /** One-time costs for this record. */
  setup?: NumberInput;
  ship?: NumberInput;
  /** Selling price per unit. */
  quoteUnit?: NumberInput;
}

export interface JobInput {
  /** Target margin on cost, in % (70 = cost + 70%). */
  targetPct?: NumberInput;
  rows: RowInput[];
  setupCount?: NumberInput;
  setupUnit?: NumberInput;
  shipping?: NumberInput;
  gstRate?: NumberInput;
  discountPct?: NumberInput;
  otherCost?: NumberInput;
  paymentFeePct?: NumberInput;
}

export interface RowResult {
  qty: number;
  setup: number;
  ship: number;
  cog: number;
  decoCost: number;
  // Product level
  productCostPerUnit: number;
  productCost: number;
  productProfit: number;
  productMarginPct: number | null;
  targetPrice: number | null;
  // Order level
  oneTimeCost: number;
  totalCost: number;
  /** Fully loaded cost per unit. */
  costPerUnit: number | null;
  grossRevenue: number;
  /** Selling price × quantity, after discount. */
  productRevenue: number;
  /** Product revenue plus the setup and shipping charged to the client. */
  revenue: number;
  profit: number;
  state: RowState;
}

export interface SummaryResult {
  totalQty: number;
  // Product level
  productCost: number;
  productGrossProfit: number;
  productMarginPct: number | null;
  // Order level
  totalSetup: number;
  totalShip: number;
  oneTimeCost: number;
  otherCost: number;
  paymentFee: number;
  /** Total order cost, including other job costs and the payment fee. */
  allInCost: number;
  loadedCostPerUnit: number | null;
  billedFees: number;
  /** Setup and shipping charged to the client at cost. */
  oneTimeCharged: number;
  /** Total revenue, ex GST. */
  taxableValue: number;
  /** Overall order profit. */
  netProfit: number;
  // Product records only (before other costs, payment fee and billed fees)
  lineCost: number;
  lineRevenueGross: number;
  discountAmount: number;
  lineRevenue: number;
  lineProfit: number;
  // Invoice
  setupFees: number;
  shippingFee: number;
  gstAmount: number;
  invoiceTotal: number;
  lossRows: number;
  unpricedRows: number;
}

export interface TargetResult {
  valid: boolean;
  /** Fraction; null if the target is invalid. */
  marginPct: number | null;
}

export interface CalcResult {
  rows: RowResult[];
  summary: SummaryResult;
  target: TargetResult;
}

/** Margin on cost: poor < 25% ≤ fair < 50% ≤ good < 100% ≤ excellent. */
export const HEALTH_MARGIN_BANDS = [0.25, 0.50, 1.00] as const;
export const ROUNDING_STEPS = [0.01, 1, 5, 10] as const;
export const MAX_ROWS = 300;
export const DEFAULT_TARGET_PCT = 50;
export const MAX_TARGET_PCT = 1000;
/** Inputs are capped here so no product or sum can overflow to Infinity. */
const MAX_INPUT = 1e12;

/** Finite, non-negative number (anything else → 0). */
export const num = (v: unknown): number => {
  const n = typeof v === 'string' ? Number(v.trim()) : Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_INPUT) : 0;
};

const pct = (v: unknown, max = 100): number => Math.min(num(v), max) / 100;
const money = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
const round2 = (n: number | null): number | null => (n === null ? null : money(n));
const round4 = (n: number | null): number | null => (n === null ? null : Math.round((n + Number.EPSILON) * 10000) / 10000);
const ratio = (a: number, b: number): number | null => (b > 0 ? a / b : null);

/** Rounds a price UP to a step (₹0.01, ₹1, ₹5, ₹10). */
export const roundUp = (value: number, step: number): number => {
  if (!(value > 0)) return 0;
  const s = (ROUNDING_STEPS as readonly number[]).includes(step) ? step : 1;
  const paise = Math.round(value * 100 * 1e6) / 1e6;
  const stepPaise = Math.round(s * 100);
  return (Math.ceil(paise / stepPaise - 1e-9) * stepPaise) / 100;
};

/** A usable target margin on cost, in %: 0 to 1000 (100% doubles the cost). */
export const isValidTarget = (v: unknown): boolean => {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return false;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= MAX_TARGET_PCT;
};

/** Cost plus `margin`, grossed up so it still holds after `discount`. */
const targetPrice = (cost: number | null, margin: number | null, discount: number): number | null =>
  cost === null || cost <= 0 || margin === null || discount >= 1 ? null : (cost * (1 + margin)) / (1 - discount);

/** One product record, unrounded. */
const calcRow = (r: RowInput, discount: number, targetMargin: number | null, passOneTimeOn: boolean): RowResult => {
  const qty = num(r.qty);
  const setup = num(r.setup);
  const ship = num(r.ship);
  const sellPrice = num(r.quoteUnit);
  const netPrice = sellPrice * (1 - discount);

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

  let state: RowState = 'ok';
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
    targetPrice: targetPrice(productCostPerUnit, targetMargin, discount),
    state,
  };
};

const roundRow = (r: RowResult): RowResult => ({
  qty: r.qty,
  setup: money(r.setup),
  ship: money(r.ship),
  cog: money(r.cog),
  decoCost: money(r.decoCost),
  productCostPerUnit: money(r.productCostPerUnit),
  productCost: money(r.productCost),
  oneTimeCost: money(r.oneTimeCost),
  totalCost: money(r.totalCost),
  costPerUnit: round2(r.costPerUnit),
  grossRevenue: money(r.grossRevenue),
  productRevenue: money(r.productRevenue),
  revenue: money(r.revenue),
  productProfit: money(r.productProfit),
  productMarginPct: round4(r.productMarginPct),
  profit: money(r.profit),
  targetPrice: round2(r.targetPrice),
  state: r.state,
});

export const calculate = (job: JobInput): CalcResult => {
  const discount = pct(job.discountPct);
  const gst = pct(job.gstRate);
  const feeRate = pct(job.paymentFeePct, 20);
  const otherCost = num(job.otherCost);
  const target = job.targetPct === undefined ? DEFAULT_TARGET_PCT : job.targetPct;
  const targetMargin = isValidTarget(target) ? Number(target) / 100 : null;

  const setupFees = num(job.setupCount) * num(job.setupUnit);
  const shippingFee = num(job.shipping);
  const billedFees = setupFees + shippingFee;
  const passOneTimeOn = billedFees === 0;

  const rows = (Array.isArray(job.rows) ? job.rows.slice(0, MAX_ROWS) : []).map(r => calcRow(r ?? {}, discount, targetMargin, passOneTimeOn));
  const sum = (fn: (r: RowResult) => number) => rows.reduce((acc, r) => acc + fn(r), 0);

  const totalQty = sum(r => r.qty);
  const productCost = sum(r => r.productCost);
  const oneTimeCost = sum(r => r.oneTimeCost);
  const lineCost = productCost + oneTimeCost;
  const lineRevenueGross = sum(r => r.grossRevenue);
  const discountAmount = lineRevenueGross * discount;
  const lineRevenue = lineRevenueGross - discountAmount;
  const lineProfit = lineRevenue - lineCost;
  const productGrossProfit = lineRevenue - productCost;

  const oneTimeCharged = passOneTimeOn ? oneTimeCost : 0;
  // Other costs and the payment fee are charged to the client too. The fee is
  // taken from the whole invoice, itself included, so revenue is grossed up to
  // cover it exactly: R = base + fee × (R + GST)  →  R = (base + fee × GST) ÷ (1 − fee).
  const gstAmount = lineRevenue * gst;   // on the products only
  const taxableValue = (lineRevenue + oneTimeCharged + billedFees + otherCost + feeRate * gstAmount) / (1 - feeRate);
  const invoiceTotal = taxableValue + gstAmount;
  const paymentFee = invoiceTotal * feeRate;
  const allInCost = lineCost + otherCost + paymentFee;
  const netProfit = taxableValue - allInCost;

  return {
    rows: rows.map(roundRow),
    summary: {
      totalQty,
      productCost: money(productCost),
      productGrossProfit: money(productGrossProfit),
      productMarginPct: round4(lineRevenue > 0 ? ratio(productGrossProfit, productCost) : null),
      totalSetup: money(sum(r => r.setup)),
      totalShip: money(sum(r => r.ship)),
      oneTimeCost: money(oneTimeCost),
      otherCost: money(otherCost),
      paymentFee: money(paymentFee),
      allInCost: money(allInCost),
      loadedCostPerUnit: round2(totalQty > 0 ? allInCost / totalQty : null),
      billedFees: money(billedFees),
      oneTimeCharged: money(oneTimeCharged),
      taxableValue: money(taxableValue),
      netProfit: money(netProfit),
      lineCost: money(lineCost),
      lineRevenueGross: money(lineRevenueGross),
      discountAmount: money(discountAmount),
      lineRevenue: money(lineRevenue),
      lineProfit: money(lineProfit),
      setupFees: money(setupFees),
      shippingFee: money(shippingFee),
      gstAmount: money(gstAmount),
      invoiceTotal: money(invoiceTotal),
      lossRows: rows.filter(r => r.state === 'loss' || r.state === 'below-cost').length,
      unpricedRows: rows.filter(r => r.state === 'no-price').length,
    },
    target: { valid: targetMargin !== null, marginPct: targetMargin },
  };
};

/** Health of a margin on cost (a fraction). */
export const health = (marginPct: number | null | undefined): Health => {
  if (marginPct === null || marginPct === undefined || !Number.isFinite(marginPct)) return 'none';
  if (marginPct < 0) return 'loss';
  if (marginPct < HEALTH_MARGIN_BANDS[0]) return 'poor';
  if (marginPct < HEALTH_MARGIN_BANDS[1]) return 'fair';
  if (marginPct < HEALTH_MARGIN_BANDS[2]) return 'good';
  return 'excellent';
};
