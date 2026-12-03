import { registerPlugin } from '@capacitor/core';
import { CustomProvider } from 'firebase/app-check';

interface NativeAppCheck {
  getLimitedUseToken(): Promise<{ token: string; expireTimeMillis: number }>;
}
const nativeAppCheck = registerPlugin<NativeAppCheck>('KandiloAppCheck');

export function nativeAppCheckProvider(): CustomProvider {
  return new CustomProvider({
    // Firebase JS getLimitedUseToken calls the provider for every request and
    // bypasses its normal token cache. Always mint a limited-use native token;
    // sharing an in-flight promise or returning a cached native session token
    // would make concurrent/retried sensitive writes fail replay protection.
    getToken: async () => {
      const result = await nativeAppCheck.getLimitedUseToken();
      if (typeof result.token !== 'string' || !result.token || !Number.isFinite(result.expireTimeMillis) || result.expireTimeMillis <= Date.now()) {
        throw new Error('Device attestation did not return a valid token.');
      }
      return result;
    },
  });
}
