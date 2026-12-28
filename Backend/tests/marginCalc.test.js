'use strict';

/**
 * Margin calculator engine. The browser engine
 * (admin/src/app/components/margin-calculator/margin-engine.ts) runs the same
 * reference cases from marginVectors.json, so the two can't disagree on them.
 */

const {
  calculate, roundUp, health, num, isValidTarget,
} = require('../services/marginCalc.service');
const VECTORS = require('./marginVectors.json');

const at4 = (v) => (typeof v === 'number' ? Math.round(v * 10000) / 10000 + 0 : v);
const pick = (actual, expected) => Object.fromEntries(Object.keys(expected).map(k => [k, at4(actual[k])]));

/** Every number anywhere in the result must be finite. */
const expectFinite = (value, path = 'result') => {
  if (typeof value === 'number') expect([path, Number.isFinite(value)]).toEqual([path, true]);
  else if (value && typeof value === 'object') Object.entries(value).forEach(([k, v]) => expectFinite(v, `${path}.${k}`));
};

describe('margin engine — reference cases', () => {
  test.each(VECTORS.map(v => [v.name, v]))('%s', (_name, v) => {
    const result = calculate(v.job);
    if (v.row) expect(pick(result.rows[0], v.row)).toEqual(v.row);
    if (v.summary) expect(pick(result.summary, v.summary)).toEqual(v.summary);
    if (v.target) expect(pick(result.target, v.target)).toEqual(v.target);
    expectFinite(result);
  });
});

describe('margin engine — reconciliation', () => {
  const job = {
    gstRate: 12, discountPct: 5, setupCount: 1, setupUnit: 600, shipping: 250, otherCost: 300, paymentFeePct: 2.36,
    rows: [{ qty: 25, unitCost: 210, decoUnit: 40, setup: 400, ship: 150, quoteUnit: 420 }, { qty: 100, unitCost: 35, quoteUnit: 79 }],
  };

  test('product profit bridges to order profit, each one-time cost taken off once', () => {
    const { summary: s } = calculate(job);
    expect(s.productGrossProfit - s.totalSetup - s.totalShip + s.billedFees).toBeCloseTo(s.netProfit, 1);
    expect(s.taxableValue - s.allInCost).toBeCloseTo(s.netProfit, 1);
    expect(s.loadedCostPerUnit).toBeCloseTo(s.allInCost / s.totalQty, 1);
  });

  test('the payment fee charged is exactly what the gateway takes from the invoice', () => {
    const rows = [{ qty: 10, unitCost: 100, decoUnit: 50, setup: 500, ship: 200, quoteUnit: 255 }];
    const plain = calculate({ gstRate: 18, rows }).summary;
    const s = calculate({ gstRate: 18, otherCost: 150, paymentFeePct: 2, rows }).summary;
    expect([plain.gstAmount, s.gstAmount]).toEqual([459, 459]);
    expect(s.paymentFee).toBeCloseTo(s.invoiceTotal * 0.02, 2);
    expect(s.taxableValue).toBeCloseTo(2550 + 500 + 200 + 150 + s.paymentFee, 2);
    expect([plain.netProfit, s.netProfit]).toEqual([1050, 1050]);
    expect(calculate({ gstRate: 100, otherCost: 150, paymentFeePct: 20, rows }).summary.netProfit).toBe(1050);
  });

  test('rows add up to the totals', () => {
    const { rows, summary: s } = calculate(job);
    const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
    expect(sum('totalCost')).toBeCloseTo(s.lineCost, 1);
    expect(sum('revenue')).toBeCloseTo(s.lineRevenue, 1);
    expect(sum('productProfit')).toBeCloseTo(s.productGrossProfit, 1);
    expect(sum('profit')).toBeCloseTo(s.lineProfit, 1);
  });

  test('setup and shipping never change margin, target price or profit', () => {
    const row = { qty: 10, unitCost: 100, decoUnit: 20, quoteUnit: 200 };
    const [without] = calculate({ rows: [row] }).rows;
    const [withCosts] = calculate({ rows: [{ ...row, setup: 9999, ship: 5555 }] }).rows;
    for (const k of ['productCostPerUnit', 'productProfit', 'productMarginPct', 'targetPrice']) expect(withCosts[k]).toBe(without[k]);
    expect(withCosts.profit).toBe(without.profit);
    expect(withCosts.revenue - without.revenue).toBe(9999 + 5555);
    // They are on the invoice once, without GST.
    const { summary } = calculate({ gstRate: 18, rows: [{ ...row, setup: 500, ship: 200 }] });
    expect(summary).toMatchObject({ taxableValue: 2700, gstAmount: 360, invoiceTotal: 3060, allInCost: 1900, netProfit: 800 });
  });

  test('an old saved job gives the same totals as the original formula', () => {
    const old = { setupCount: 3, setupUnit: 250, shipping: 400, gstRate: 18,
      rows: [{ qty: 40, unitCost: 150, decoUnit: 25, setup: 600, ship: 300, quoteUnit: 290 }, { qty: 10, unitCost: 500, quoteUnit: 650 }] };
    const lineCost = 40 * 150 + 40 * 25 + 600 + 300 + 10 * 500;
    const quote = 40 * 290 + 10 * 650;
    const grand = quote + 400 + 750;
    const { summary } = calculate(old);
    expect(summary).toMatchObject({ grandTotal: grand, profitSubtotal: grand - lineCost, totalQuote: quote });
    expect(summary.overallMarginPct).toBeCloseTo((grand - lineCost) / grand, 4);
    expect(summary.incGst).toBeCloseTo(grand + quote * 0.18, 2);
  });
});

describe('margin engine — target pricing', () => {
  const row = { qty: 60, unitCost: 260, decoUnit: 45, setup: 800, ship: 400 };

  test.each([[0], [25], [70], [100], [250]])('selling at the target prices gives a %s%% margin', (t) => {
    for (const discountPct of [0, 5]) {
      const job = { targetPct: t, discountPct, rows: [row] };
      const [r] = calculate(job).rows;
      const sellAt = (quoteUnit) => calculate({ ...job, rows: [{ ...row, quoteUnit }] }).rows[0];
      expect(sellAt(r.targetPrice).productMarginPct).toBeCloseTo(t / 100, 3);
    }
  });

  test('valid targets are 0% to 1000%', () => {
    expect([0, '70', 100, 1000].map(isValidTarget)).toEqual([true, true, true, true]);
    expect([1001, -1, '', null, undefined, NaN, Infinity, 'abc'].map(isValidTarget)).toEqual(Array(8).fill(false));
  });
});

describe('helpers', () => {
  test('roundUp never rounds a price down and survives float noise', () => {
    expect(roundUp(151.01, 1)).toBe(152);
    expect(roundUp(151, 1)).toBe(151);
    expect(roundUp(0.1 + 0.2, 0.01)).toBe(0.3);
    expect(roundUp(101, 5)).toBe(105);
    expect(roundUp(100, 10)).toBe(100);
  });

  test('num', () => {
    expect([NaN, Infinity, -1, null, undefined, 'x', '', ' 7 '].map(num)).toEqual([0, 0, 0, 0, 0, 0, 0, 7]);
  });

  test('health bands (margin on cost)', () => {
    expect([-0.1, 0.1, 0.25, 0.7, 1, 1.5, null].map(health)).toEqual(['loss', 'poor', 'fair', 'good', 'excellent', 'excellent', 'none']);
  });
});
