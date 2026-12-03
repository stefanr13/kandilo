import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('App auth routing', () => {
  it('does not gate app routing on email verification', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    const invitationIndex = source.indexOf('if (pendingInvitationId) {');
    const appIndex = source.indexOf('<AuthenticatedApp');

    expect(source).not.toContain('EmailVerificationGate');
    expect(source).not.toContain('emailVerificationRefreshKey');
    expect(source).not.toContain('if (!user.isAnonymous && user.emailVerified !== true) {');
    expect(invitationIndex).toBeGreaterThan(source.indexOf('if (!user) {'));
    expect(appIndex).toBeGreaterThan(invitationIndex);
  });
});
