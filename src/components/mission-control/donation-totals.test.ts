import { describe, expect, it } from 'vitest';
import { formatDonationTotals } from './donation-totals';

describe('currency-aware donation totals', () => {
  it('combines like currencies across parishes without mixing currencies or losing cents', () => {
    expect(formatDonationTotals([
      { donationTotals: [{ currency: 'USD', amount: 123.45 }, { currency: 'CAD', amount: 50 }] },
      { donationTotals: [{ currency: 'USD', amount: 10.25 }], unclassifiedDonationCount: 1 },
    ])).toBe('CAD 50.00 · USD 133.70 · 1 with other or missing currency excluded');
  });
  it('distinguishes unavailable currency data from an empty ledger', () => {
    expect(formatDonationTotals([{}])).toBe('Unavailable');
    expect(formatDonationTotals([{ donationTotals: [] }])).toBe('No completed donations');
  });
});
