import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { expect, it } from 'vitest';
import EventPerformerDetails from './EventPerformerDetails';

it('renders published performer details while excluding unsafe links and draft performers', () => {
  const html = renderToString(createElement(EventPerformerDetails, {
    performerIds: ['choir', 'draft'], performers: [
      { id: 'choir', eventId: 'festival', name: 'Parish choir', subtitle: 'Evening performance', description: 'Traditional hymns', imageURL: 'javascript:alert(1)', published: true,
        links: ['https://example.com/choir', 'javascript:alert(1)', 'https://secret:password@example.com', 'http://example.com'] },
      { id: 'draft', eventId: 'festival', name: 'Unannounced artist', subtitle: '', description: '', imageURL: '', published: false, links: [] },
    ],
  }));
  expect(html).toContain('Traditional hymns');
  expect(html).toContain('https://example.com/choir');
  expect(html).toContain('noopener noreferrer');
  expect(html).not.toContain('javascript:');
  expect(html).not.toContain('secret:password');
  expect(html).not.toContain('http://');
  expect(html).not.toContain('Unannounced');
});
