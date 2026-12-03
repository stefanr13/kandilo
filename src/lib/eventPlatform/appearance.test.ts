import { describe, expect, it } from 'vitest';
import { contrastingText, DEFAULT_EVENT_APPEARANCE, eventImageUrl, normalizeEventAppearance, validateEventAppearance } from './appearance';

describe('festival appearance validation', () => {
  it('keeps legacy pages usable and projects only known safe fields', () => {
    expect(normalizeEventAppearance(undefined)).toEqual(DEFAULT_EVENT_APPEARANCE);
    const value = normalizeEventAppearance({ accentColor: 'url(javascript:alert(1))', heroColor: '#ABCDEF', staffNotes: 'private', logoURL: 'javascript:alert(1)', sectionOrder: ['tickets', 'tickets'] });
    expect(value).toEqual({ ...DEFAULT_EVENT_APPEARANCE, heroColor: '#abcdef' });
    expect(value).not.toHaveProperty('staffNotes');
  });
  it.each([
    { accentColor: 'red; background:url(https://invalid)' }, { headingFont: 'custom-css' },
    { imagePositionX: -1 }, { imagePositionY: 101 }, { imageOverlay: 1.5 },
    { showVenue: 'false' }, { sectionOrder: ['tickets', 'schedule', 'foodDrink', 'campaigns', 'campaigns'] },
    { logoURL: 'https://user:password@example.com/image.png' }, { customCSS: 'body{}' }, { ticketLabel: '' },
  ])('rejects unsafe or malformed appearance settings %j', (value) => {
    expect(() => validateEventAppearance(value)).toThrow();
  });
  it('accepts local Storage URLs only when explicitly validating emulator input', () => {
    const local = 'http://127.0.0.1:9198/v0/b/test/o/image';
    expect(() => eventImageUrl(local)).toThrow();
    expect(eventImageUrl(local, true)).toBe(local);
    expect(() => eventImageUrl('http://127.0.0.1:3000/private', true)).toThrow();
  });
  it('does not share mutable section order with defaults', () => {
    normalizeEventAppearance(null).sectionOrder.reverse();
    expect(DEFAULT_EVENT_APPEARANCE.sectionOrder[0]).toBe('tickets');
  });
  it('selects text with at least 4.5:1 contrast across the color space', () => {
    const luminance = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return r * 0.2126 + g * 0.7152 + b * 0.0722;
    };
    for (let r = 0; r <= 255; r += 17) for (let g = 0; g <= 255; g += 17) for (let b = 0; b <= 255; b += 17) {
      const color = `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
      const bg = luminance(color), text = luminance(contrastingText(color));
      expect((Math.max(bg, text) + 0.05) / (Math.min(bg, text) + 0.05)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
