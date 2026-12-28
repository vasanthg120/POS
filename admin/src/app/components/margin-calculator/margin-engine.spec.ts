import { calculate, health, isValidTarget, JobInput, roundUp } from './margin-engine';
import vectors from '../../../../../Backend/tests/marginVectors.json';

/** The server engine runs the same cases (Backend/tests/marginCalc.test.js). */
interface Vector {
  name: string;
  job: unknown;
  row?: Record<string, unknown>;
  summary?: Record<string, unknown>;
  target?: Record<string, unknown>;
}

/** Summary fields only the server returns, for older saved jobs. */
const SERVER_ONLY = ['marginPct', 'overallMarginPct'];
const at4 = (v: unknown) => (typeof v === 'number' ? Math.round(v * 10000) / 10000 + 0 : v);
const pick = (actual: object, expected: object) =>
  Object.fromEntries(Object.keys(expected).map(k => [k, at4((actual as Record<string, unknown>)[k])]));

const nonFinite = (value: unknown): boolean =>
  typeof value === 'number' ? !Number.isFinite(value)
    : value !== null && typeof value === 'object' && Object.values(value).some(nonFinite);

describe('margin-engine', () => {
  for (const v of vectors as Vector[]) {
    it(v.name, () => {
      const result = calculate(v.job as JobInput);
      if (v.row) expect(pick(result.rows[0], v.row)).toEqual(v.row);
      if (v.summary) {
        const expected = Object.fromEntries(Object.entries(v.summary).filter(([k]) => !SERVER_ONLY.includes(k)));
        expect(pick(result.summary, expected)).toEqual(expected);
      }
      if (v.target) expect(pick(result.target, v.target)).toEqual(v.target);
      expect(nonFinite(result)).toBe(false);
    });
  }

  it('accepts targets from 0% to 1000%', () => {
    expect([0, 100, 1000].every(isValidTarget)).toBe(true);
    expect([1001, -1, null, undefined, NaN, Infinity].some(isValidTarget)).toBe(false);
  });

  it('rounds prices up and grades margins', () => {
    expect(roundUp(151.01, 1)).toBe(152);
    expect(roundUp(101, 5)).toBe(105);
    expect([-0.1, 0.1, 0.25, 0.7, 1, null].map(health)).toEqual(['loss', 'poor', 'fair', 'good', 'excellent', 'none']);
  });
});
