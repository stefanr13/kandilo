import type { CSSProperties } from 'react';
import { contrastingText, normalizeEventAppearance } from '../../../functions/src/shared/eventAppearance';
export * from '../../../functions/src/shared/eventAppearance';

export function eventAppearanceStyle(value: unknown): CSSProperties {
  const a = normalizeEventAppearance(value);
  return {
    '--event-accent': a.accentColor, '--event-on-accent': contrastingText(a.accentColor),
    '--event-bg': a.backgroundColor, '--event-ink': contrastingText(a.backgroundColor),
    '--event-surface': a.surfaceColor, '--event-on-surface': contrastingText(a.surfaceColor),
    '--event-hero': a.heroColor, '--event-on-hero': contrastingText(a.heroColor),
    '--event-ticket': a.ticketColor, '--event-on-ticket': contrastingText(a.ticketColor),
    '--event-radius': a.cornerStyle === 'square' ? '4px' : '28px',
    '--event-heading': a.headingFont === 'classic' ? 'Georgia, "Times New Roman", serif' : 'var(--font-sans)',
  } as CSSProperties;
}
