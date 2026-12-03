import { createECDH } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  auth: { currentUser: { uid: 'user-1' } as { uid: string } | null },
  native: vi.fn(() => true), permission: vi.fn(), requestPermission: vi.fn(), register: vi.fn(), addToken: vi.fn(),
  listeners: new Map<string, (event: never) => void>(),
  assign: vi.fn(),
}));
vi.mock('./firebase/auth', () => ({ auth: mocks.auth }));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: mocks.native, getPlatform: () => 'android' } }));
vi.mock('./firebase/messaging', () => ({ getMessagingInstance: vi.fn() }));
vi.mock('./db/profile', () => ({ addFcmToken: mocks.addToken }));
vi.mock('./api/client', () => ({ callFunction: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@capacitor/push-notifications', () => ({ PushNotifications: {
  checkPermissions: mocks.permission, requestPermissions: mocks.requestPermission, register: mocks.register,
  createChannel: vi.fn().mockResolvedValue(undefined),
  addListener: vi.fn(async (name, fn) => { mocks.listeners.set(name, fn); }),
  removeAllDeliveredNotifications: vi.fn().mockResolvedValue(undefined), unregister: vi.fn().mockResolvedValue(undefined),
} }));
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
function emit(name: string, value: unknown) { mocks.listeners.get(name)?.(value as never); }

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.native.mockReturnValue(true);
  mocks.listeners.clear();
  mocks.auth.currentUser = { uid: 'user-1' };
  mocks.permission.mockResolvedValue({ receive: 'granted' });
  mocks.requestPermission.mockResolvedValue({ receive: 'granted' });
  mocks.register.mockResolvedValue(undefined);
  mocks.addToken.mockResolvedValue(undefined);
  vi.stubGlobal('localStorage', { setItem: vi.fn(), getItem: () => null, removeItem: vi.fn() });
  vi.stubGlobal('window', { location: { assign: mocks.assign } });
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('does not enroll a signed-out account after permission completes', async () => {
  let resolve!: (permission: unknown) => void;
  mocks.permission.mockReturnValue(new Promise((done) => { resolve = done; }));
  const { requestNotificationPermission } = await import('./notifications');
  const result = requestNotificationPermission('user-1');
  mocks.auth.currentUser = { uid: 'user-2' };
  resolve({ receive: 'granted' });
  expect(await result).toBe(false);
  expect(mocks.register).not.toHaveBeenCalled();
});

it('supports Android permission rationale before registering an FCM token', async () => {
  mocks.permission.mockResolvedValue({ receive: 'prompt-with-rationale' });
  const { requestNotificationPermission } = await import('./notifications');
  const result = requestNotificationPermission('user-1');
  await settle();
  emit('registration', { value: 'fcm-device-token' });
  expect(await result).toBe(true);
  expect(mocks.requestPermission).toHaveBeenCalledOnce();
  expect(mocks.addToken).toHaveBeenCalledWith('user-1', 'fcm-device-token');
});

it('does not prompt during passive enrollment', async () => {
  mocks.permission.mockResolvedValue({ receive: 'prompt-with-rationale' });
  const { requestNotificationPermission } = await import('./notifications');
  expect(await requestNotificationPermission('user-1', false)).toBe(false);
  expect(mocks.requestPermission).not.toHaveBeenCalled();
});

it('cancels pending native enrollment when logging out and ignores late tokens', async () => {
  const { requestNotificationPermission, unregisterNotifications } = await import('./notifications');
  const result = requestNotificationPermission('user-1');
  await settle();
  await unregisterNotifications('user-1');
  emit('registration', { value: 'late-token' });
  expect(await result).toBe(false);
  expect(mocks.addToken).not.toHaveBeenCalled();
});

it('does not let an old native registration failure reject a newer enrollment', async () => {
  let rejectOld!: (error: Error) => void;
  mocks.register.mockReturnValueOnce(new Promise((_, reject) => { rejectOld = reject; }));
  const { requestNotificationPermission, unregisterNotifications } = await import('./notifications');
  const oldResult = requestNotificationPermission('user-1');
  await settle();
  await unregisterNotifications('user-1');
  expect(await oldResult).toBe(false);
  const newResult = requestNotificationPermission('user-1');
  await settle();
  rejectOld(new Error('Late failure from the previous registration'));
  await settle();
  emit('registration', { value: 'new-token' });
  expect(await newResult).toBe(true);
});

it('only routes notification taps to validated local event paths', async () => {
  const { requestNotificationPermission } = await import('./notifications');
  const result = requestNotificationPermission('user-1');
  await settle();
  emit('registration', { value: 'fcm-token' });
  await result;
  emit('pushNotificationActionPerformed', { notification: { data: { eventSlug: '//malicious.example' } } });
  expect(mocks.assign).toHaveBeenLastCalledWith('/');
  emit('pushNotificationActionPerformed', { notification: { data: { eventSlug: 'fall-festival' } } });
  expect(mocks.assign).toHaveBeenLastCalledWith('/e/fall-festival');
});

it.each(['', 'BN...'])('skips the browser permission prompt for an unavailable VAPID key (%s)', async (value) => {
  mocks.native.mockReturnValue(false);
  vi.stubEnv('VITE_FIREBASE_VAPID_KEY', value);
  vi.stubGlobal('window', { Notification: { permission: 'default', requestPermission: mocks.requestPermission } });
  vi.stubGlobal('navigator', { serviceWorker: {} });
  const { requestNotificationPermission } = await import('./notifications');
  expect(await requestNotificationPermission('user-1')).toBe(false);
  expect(mocks.requestPermission).not.toHaveBeenCalled();
});

it('recognizes a configured P-256 browser push key', async () => {
  const key = createECDH('prime256v1').generateKeys().toString('base64url');
  vi.stubEnv('VITE_FIREBASE_VAPID_KEY', key);
  vi.stubGlobal('window', { Notification: {} });
  vi.stubGlobal('navigator', { serviceWorker: {} });
  const { configuredWebPushKey } = await import('./webPush');
  expect(configuredWebPushKey()).toBe(key);
});
