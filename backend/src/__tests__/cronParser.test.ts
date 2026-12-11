import { describe, expect, it } from 'vitest';
import { getNextRunDates, isValidCronExpression, matchesCron } from '../utils/cronParser';

describe('cronParser', () => {
  it('validates standard 5-field cron expressions', () => {
    expect(isValidCronExpression('0 8 * * 1-5')).toBe(true);
    expect(isValidCronExpression('*/15 * * * *')).toBe(true);
    expect(isValidCronExpression('0 0 1,15 * 0,7')).toBe(true);
    expect(isValidCronExpression('invalid cron')).toBe(false);
    expect(isValidCronExpression('65 * * * *')).toBe(false);
  });

  it('matches dates accurately and computes next run dates', () => {
    const friday8am = new Date(2026, 11, 11, 8, 0, 0); // Friday Dec 11, 2026 08:00 local
    expect(matchesCron('0 8 * * 1-5', friday8am)).toBe(true);
    expect(matchesCron('5 8 * * 1-5', friday8am)).toBe(false);

    const next = getNextRunDates('*/30 * * * *', 3, new Date(2026, 11, 11, 10, 5, 0));
    expect(next).toHaveLength(3);
    expect(next[0].getMinutes()).toBe(30);
    expect(next[1].getMinutes()).toBe(0);
    expect(next[2].getMinutes()).toBe(30);
  });
});
