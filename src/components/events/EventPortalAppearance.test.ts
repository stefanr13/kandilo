import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { EventPortalData } from '../../hooks/useEventPortal';
import { DEFAULT_EVENT_APPEARANCE } from '../../lib/eventPlatform/appearance';

vi.mock('../../hooks/useEventPortal', () => ({ useEventPortal: vi.fn() }));
vi.mock('../../lib/api/eventPlatform', () => ({ getEventFoodOrder: vi.fn(), submitEventFoodOrder: vi.fn() }));
vi.mock('./EventCampaignDonation', () => ({ default: () => null }));
vi.mock('./EventTickets', () => ({ default: ({ preview }: { preview: boolean }) => createElement('section', { id: 'tickets', 'data-preview': String(preview) }, 'Admission') }));
import { EventPortalView } from './EventPortalScreen';

const data: EventPortalData = {
  portal: {
    id: 'festival', organizationId: 'parish', organizationType: 'church', churchId: 'parish', slug: 'festival',
    title: '<Summer & community>', description: 'Everyone is welcome.', status: 'published',
    startsAt: new Date('2026-10-03T12:00:00Z'), endsAt: new Date('2026-10-03T23:00:00Z'),
    venueName: 'Parish hall', venueAddress: '123 Main Street', heroImageURL: 'https://example.com/banner.webp',
    modules: ['tickets', 'foodDrink', 'schedule', 'campaigns', 'info'], focusEnabled: false, focusStartsAt: null, focusEndsAt: null,
    ticketsEnabled: true, gateScanningEnabled: true, reEntryEnabled: false, foodDrinkEnabled: true, foodOrderingEnabled: true, campaignsEnabled: true,
    setupChecklist: { basics: true, tickets: true, schedule: true, foodDrink: true, campaigns: true, staff: true, payments: true },
  },
  ticketTiers: [], scheduleItems: [], performers: [], menuItems: [], campaigns: [], announcements: [], loading: false, error: '',
};
const render = (appearance = DEFAULT_EVENT_APPEARANCE) => renderToStaticMarkup(createElement(EventPortalView, {
  slug: 'festival', preview: true, data: { ...data, portal: { ...data.portal!, appearance } },
}));

it('keeps admission visible with the last update time after a background refresh fails', () => {
  const html = renderToStaticMarkup(createElement(EventPortalView, {
    slug: 'festival', preview: true, data: { ...data, lastUpdatedAt: Date.now() - 30_000, error: 'Unable to refresh this event right now.' },
  }));
  expect(html).toContain('Showing details last updated');
  expect(html).toContain('id="tickets"');
  expect(html).not.toContain('Event unavailable');
});

it('applies saved design, labels and image position without interpreting custom text as markup', () => {
  const html = render({ ...DEFAULT_EVENT_APPEARANCE, accentColor: '#245c43', logoURL: 'https://example.com/logo.png', logoAlt: 'Parish crest', imagePositionX: 25, imagePositionY: 80, textAlign: 'center', headingFont: 'classic', ticketLabel: 'Get admission' });
  expect(html).toContain('--event-accent:#245c43');
  expect(html).toContain('object-position:25% 80%');
  expect(html).toContain('alt="Parish crest"');
  expect(html).toContain('Get admission');
  expect(html).toContain('&lt;Summer &amp; community&gt;');
  expect(html).not.toContain('<Summer');
});

it('renders the chosen section order in the actual document and honors visibility', () => {
  const html = render({ ...DEFAULT_EVENT_APPEARANCE, sectionOrder: ['info', 'schedule', 'campaigns', 'foodDrink', 'tickets'], showSchedule: false });
  expect(html).not.toContain('id="schedule"');
  expect(html.indexOf('Parish hall')).toBeLessThan(html.indexOf('id="campaigns"'));
  expect(html.indexOf('id="campaigns"')).toBeLessThan(html.indexOf('id="food"'));
  expect(html.indexOf('id="food"')).toBeLessThan(html.indexOf('id="tickets"'));
  expect(html).toContain('data-preview="true"');
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Submit pickup order/);
  expect(render({ ...DEFAULT_EVENT_APPEARANCE, showVenue: false })).not.toContain('Parish hall');
});
