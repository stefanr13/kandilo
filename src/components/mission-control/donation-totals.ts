import type { SuperAdminChurchStats } from '../../domain/church';

/** An older backend cannot safely supply currency-aware totals. */
export function formatDonationTotals(churches: Pick<SuperAdminChurchStats, 'donationTotals' | 'unclassifiedDonationCount'>[]): string {
  if (churches.some((church) => !church.donationTotals)) return 'Unavailable';
  const totals = new Map<string, number>();
  let excluded = 0;
  for (const church of churches) {
    for (const { currency, amount } of church.donationTotals ?? []) {
      totals.set(currency, (totals.get(currency) ?? 0) + amount);
    }
    excluded += church.unclassifiedDonationCount ?? 0;
  }
  const values = [...totals].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) =>
    `${currency} ${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
  if (excluded) values.push(`${excluded} with other or missing currency excluded`);
  return values.join(' · ') || 'No completed donations';
}
