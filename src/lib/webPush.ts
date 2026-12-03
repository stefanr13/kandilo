// Firebase Web Push expects an uncompressed P-256 public key in base64url form.
export function configuredWebPushKey(): string | undefined {
  const key = import.meta.env.VITE_FIREBASE_VAPID_KEY?.trim();
  if (!key || !/^B[A-P][A-Za-z0-9_-]{85}=?$/.test(key)) return undefined;
  if (typeof window === 'undefined' || !('Notification' in window)
    || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return undefined;
  return key;
}
