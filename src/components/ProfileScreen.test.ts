import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { User } from 'firebase/auth';
import { expect, it, vi } from 'vitest';
import ProfileScreen from './ProfileScreen';

vi.mock('../lib/auth', () => ({ signOut: vi.fn() }));
vi.mock('../lib/api/churches', () => ({}));
vi.mock('../lib/db/churches', () => ({}));
vi.mock('../lib/db/profile', () => ({ EMPTY_TAX_RECEIPT_ADDRESS: {} }));
vi.mock('../lib/storage/uploads', () => ({}));

it('keeps an unloaded profile private and disables edits and save', () => {
  const user = { uid: 'test-member', providerData: [], displayName: 'Member' } as unknown as User;
  const html = renderToStaticMarkup(createElement(ProfileScreen, {
    user, language: 'English', onLanguageChange: vi.fn(), onBack: vi.fn(),
  }));
  expect(html).toMatch(/<fieldset[^>]* disabled=""/);
  expect(html).toMatch(/<button[^>]* disabled=""[^>]*>Update Profile<\/button>/i);
  expect(html).not.toMatch(/type="checkbox"[^>]* checked/);
  expect(html).not.toContain('pravatar');
});
