// Portable schema shared by the public page and Functions. No server imports.
export const EVENT_SECTIONS = ['tickets', 'schedule', 'foodDrink', 'campaigns', 'info'] as const;
export type EventSection = typeof EVENT_SECTIONS[number];
export interface EventAppearance {
  logoURL: string;
  logoAlt: string;
  accentColor: string;
  backgroundColor: string;
  surfaceColor: string;
  heroColor: string;
  ticketColor: string;
  imagePositionX: number;
  imagePositionY: number;
  imageOverlay: number;
  heroSize: 'compact' | 'standard' | 'tall';
  textAlign: 'left' | 'center';
  headingFont: 'modern' | 'classic';
  cornerStyle: 'soft' | 'square';
  layout: 'columns' | 'stacked';
  eyebrow: string;
  ticketLabel: string;
  foodLabel: string;
  showSchedule: boolean;
  showVenue: boolean;
  sectionOrder: EventSection[];
}

export const DEFAULT_EVENT_APPEARANCE: EventAppearance = {
  logoURL: '', logoAlt: 'Festival logo', accentColor: '#800000', backgroundColor: '#f6f3ee',
  surfaceColor: '#ffffff', heroColor: '#111827', ticketColor: '#030712',
  imagePositionX: 50, imagePositionY: 50, imageOverlay: 55,
  heroSize: 'standard', textAlign: 'left', headingFont: 'modern', cornerStyle: 'soft', layout: 'columns',
  eyebrow: 'Kandilo Events', ticketLabel: 'Entry Tickets', foodLabel: 'Food & Drink',
  showSchedule: true, showVenue: true, sectionOrder: ['tickets', 'foodDrink', 'schedule', 'campaigns', 'info'],
};
const colors = ['accentColor', 'backgroundColor', 'surfaceColor', 'heroColor', 'ticketColor'];
const choices: Record<string, readonly string[]> = {
  heroSize: ['compact', 'standard', 'tall'], textAlign: ['left', 'center'],
  headingFont: ['modern', 'classic'], cornerStyle: ['soft', 'square'], layout: ['columns', 'stacked'],
};
const limits: Record<string, number> = { logoAlt: 120, eyebrow: 80, ticketLabel: 40, foodLabel: 40 };

export function eventImageUrl(value: unknown, allowEmulator = false): string {
  if (value === '') return '';
  if (typeof value !== 'string' || value.length > 2000) throw new Error('Choose a valid HTTPS image URL.');
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new Error('Choose a valid HTTPS image URL.'); }
  const local = allowEmulator && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname) && url.port === '9198';
  if ((!local && url.protocol !== 'https:') || url.username || url.password) throw new Error('Choose a valid HTTPS image URL without embedded credentials.');
  return url.href;
}

function fieldValue(key: string, value: unknown, allowEmulator: boolean): unknown {
  if (key === 'logoURL') return eventImageUrl(value, allowEmulator);
  if (colors.includes(key)) {
    if (typeof value !== 'string' || !/^#[a-fA-F0-9]{6}$/.test(value)) throw new Error('Colors must use six-digit hex values, such as #800000.');
    return value.toLowerCase();
  }
  if (key in choices) {
    if (typeof value !== 'string' || !choices[key].includes(value)) throw new Error(`Choose a valid ${key}.`);
    return value;
  }
  if (key in limits) {
    if (typeof value !== 'string' || value.trim().length > limits[key] || (!value.trim() && key !== 'eyebrow')) throw new Error(`Enter valid ${key} text (up to ${limits[key]} characters).`);
    return value.trim();
  }
  if (['imagePositionX', 'imagePositionY', 'imageOverlay'].includes(key)) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100) throw new Error('Image positioning and shading must be between 0 and 100.');
    return value;
  }
  if (key === 'showSchedule' || key === 'showVenue') {
    if (typeof value !== 'boolean') throw new Error('Section visibility must be true or false.');
    return value;
  }
  if (key === 'sectionOrder') {
    if (!Array.isArray(value) || value.length !== EVENT_SECTIONS.length || new Set(value).size !== EVENT_SECTIONS.length
      || value.some((item) => !EVENT_SECTIONS.includes(item))) throw new Error('Section order must contain each festival section once.');
    return [...value];
  }
  throw new Error('Unknown appearance setting.');
}

export function validateEventAppearance(value: unknown, allowEmulator = false): EventAppearance {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Choose valid festival appearance settings.');
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !Object.prototype.hasOwnProperty.call(DEFAULT_EVENT_APPEARANCE, key))) throw new Error('Unknown appearance setting.');
  return Object.fromEntries(Object.entries(DEFAULT_EVENT_APPEARANCE).map(([key, fallback]) => [key,
    fieldValue(key, record[key] === undefined ? fallback : record[key], allowEmulator),
  ])) as unknown as EventAppearance;
}

// Legacy or malformed stored fields fall back individually. Never project extra keys.
export function normalizeEventAppearance(value: unknown): EventAppearance {
  const record = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return Object.fromEntries(Object.entries(DEFAULT_EVENT_APPEARANCE).map(([key, fallback]) => {
    try { return [key, fieldValue(key, record[key] ?? fallback, true)]; }
    catch { return [key, Array.isArray(fallback) ? [...fallback] : fallback]; }
  })) as unknown as EventAppearance;
}

export function contrastingText(hex: string): '#ffffff' | '#111111' | '#000000' {
  const [r, g, b] = [1, 3, 5].map((offset) => {
    const channel = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  // Choose the stronger contrast against white or near-black, including mid-tones.
  const dark = (luminance + 0.05) / 0.055605;
  const light = 1.05 / (luminance + 0.05);
  if (Math.max(dark, light) < 4.5) return '#000000';
  return dark > light ? '#111111' : '#ffffff';
}
