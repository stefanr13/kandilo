import { deleteApp, initializeApp } from 'firebase/app';
import { getLimitedUseToken, initializeAppCheck } from 'firebase/app-check';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
const getNativeToken = vi.hoisted(() => vi.fn());
vi.mock('@capacitor/core', () => ({ registerPlugin: () => ({ getLimitedUseToken: getNativeToken }) }));
import { nativeAppCheckProvider } from './native-app-check';

const app = initializeApp({ projectId: 'native-app-check-test', apiKey: 'synthetic-api-key', appId: '1:123:web:synthetic' }, 'native-app-check-test');
const appCheck = initializeAppCheck(app, { provider: nativeAppCheckProvider(), isTokenAutoRefreshEnabled: false });
beforeEach(() => {
  getNativeToken.mockReset();
  let sequence = 0;
  getNativeToken.mockImplementation(async () => ({ token: `attestation-${++sequence}`, expireTimeMillis: Date.now() + 60_000 }));
});
afterAll(() => deleteApp(app));

describe('native attestation with the actual Firebase JS App Check SDK', () => {
  it('obtains distinct fresh native tokens for concurrent replay-protected calls', async () => {
    const [first, second] = await Promise.all([getLimitedUseToken(appCheck), getLimitedUseToken(appCheck)]);
    expect(first.token).not.toBe(second.token);
    expect(getNativeToken).toHaveBeenCalledTimes(2);
    const third = await getLimitedUseToken(appCheck);
    expect(third.token).not.toBe(first.token);
    expect(getNativeToken).toHaveBeenCalledTimes(3);
  });

  it('fails closed when native attestation fails', async () => {
    getNativeToken.mockRejectedValue(new Error('Attestation failed'));
    await expect(getLimitedUseToken(appCheck)).rejects.toThrow('Attestation failed');
  });

  it.each([
    { token: '', expireTimeMillis: Date.now() + 60_000 },
    { token: 'expired', expireTimeMillis: 1 },
    { token: 'invalid', expireTimeMillis: Number.NaN },
  ])('rejects malformed or expired native tokens', async (token) => {
    getNativeToken.mockResolvedValue(token);
    await expect(getLimitedUseToken(appCheck)).rejects.toThrow('valid token');
  });
});
