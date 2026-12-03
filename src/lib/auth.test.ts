import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  auth: { currentUser: null as null | Record<string, unknown> },
  createUser: vi.fn(),
  updateProfile: vi.fn(),
  sendVerification: vi.fn(),
  brandedVerification: vi.fn(),
  profile: vi.fn(),
  markEmailSent: vi.fn(),
  native: vi.fn(),
  popup: vi.fn(),
  nativeGoogle: vi.fn(),
  nativeSignOut: vi.fn(),
  googleCredential: vi.fn(),
  signInWithCredential: vi.fn(),
  reauthenticate: vi.fn(),
  deleteUser: vi.fn(),
  unregister: vi.fn(),
}));
vi.mock('@capacitor-firebase/authentication', () => ({ FirebaseAuthentication: { signInWithGoogle: mocks.nativeGoogle, signOut: mocks.nativeSignOut } }));
vi.mock('./notifications', () => ({ unregisterNotifications: mocks.unregister }));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: mocks.native } }));
vi.mock('./firebase/auth', () => ({ auth: mocks.auth }));
vi.mock('./api/auth', () => ({ sendEmailVerificationEmail: mocks.brandedVerification, sendPasswordResetEmail: vi.fn() }));
vi.mock('./emailVerificationThrottle', () => ({ markEmailVerificationEmailSent: mocks.markEmailSent }));
vi.mock('./db/profile', () => ({ createOrUpdateUserProfile: mocks.profile }));
vi.mock('firebase/auth', () => ({
  GoogleAuthProvider: class { static credential = mocks.googleCredential; },
  EmailAuthProvider: {},
  createUserWithEmailAndPassword: mocks.createUser,
  updateProfile: mocks.updateProfile,
  sendEmailVerification: mocks.sendVerification,
  signInWithPopup: mocks.popup,
  signInWithEmailAndPassword: vi.fn(), signOut: vi.fn(), signInAnonymously: vi.fn(),
  signInWithCredential: mocks.signInWithCredential,
  deleteUser: mocks.deleteUser, reauthenticateWithCredential: mocks.reauthenticate, reauthenticateWithPopup: vi.fn(),
}));

import { deleteAccount, sendAccountEmailVerification, signInWithGoogle, signUp } from './auth';

const user = { uid: 'new-user', email: 'member@example.com', displayName: 'Member', photoURL: null };
const credential = { user };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.native.mockReturnValue(false);
  mocks.createUser.mockResolvedValue(credential);
  mocks.updateProfile.mockResolvedValue(undefined);
  mocks.sendVerification.mockResolvedValue(undefined);
  mocks.profile.mockResolvedValue(undefined);
  mocks.popup.mockResolvedValue(credential);
  mocks.nativeGoogle.mockResolvedValue({ credential: { idToken: 'google-id-token' } });
  mocks.googleCredential.mockReturnValue({ providerId: 'google.com', idToken: 'google-id-token' });
  mocks.signInWithCredential.mockResolvedValue(credential);
  mocks.reauthenticate.mockResolvedValue(credential);
  mocks.unregister.mockResolvedValue(undefined);
  mocks.nativeSignOut.mockResolvedValue(undefined);
  mocks.deleteUser.mockResolvedValue(undefined);
  mocks.auth.currentUser = null;
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.stubGlobal('window', { location: { protocol: 'https:', origin: 'https://app.kandilo.org', replace: vi.fn() } });
});

describe('native Google credentials', () => {
  it('bridges the Google ID token into the existing web Firebase session', async () => {
    mocks.native.mockReturnValue(true);
    await expect(signInWithGoogle()).resolves.toBe(credential);
    expect(mocks.nativeGoogle).toHaveBeenCalledWith({ skipNativeAuth: true });
    expect(mocks.googleCredential).toHaveBeenCalledWith('google-id-token');
    expect(mocks.signInWithCredential).toHaveBeenCalledWith(mocks.auth, mocks.googleCredential.mock.results[0].value);
    expect(mocks.popup).not.toHaveBeenCalled();
  });

  it('rejects a missing provider ID token before creating a Firebase session', async () => {
    mocks.native.mockReturnValue(true);
    mocks.nativeGoogle.mockResolvedValue({ credential: null });
    await expect(signInWithGoogle()).rejects.toMatchObject({ code: 'auth/invalid-credential' });
    expect(mocks.signInWithCredential).not.toHaveBeenCalled();
  });

  it('does not delete an account if the wrong Google account was selected for reauthentication', async () => {
    mocks.native.mockReturnValue(true);
    mocks.auth.currentUser = { ...user, providerData: [{ providerId: 'google.com' }] };
    mocks.reauthenticate.mockRejectedValue({ code: 'auth/user-mismatch' });
    await expect(deleteAccount('')).rejects.toMatchObject({ code: 'auth/user-mismatch' });
    expect(mocks.deleteUser).not.toHaveBeenCalled();
    expect(mocks.unregister).not.toHaveBeenCalled();
  });

  it('reauthenticates on native Google and clears provider state after account deletion', async () => {
    mocks.native.mockReturnValue(true);
    mocks.auth.currentUser = { ...user, providerData: [{ providerId: 'google.com' }] };
    await deleteAccount('');
    expect(mocks.reauthenticate).toHaveBeenCalledWith(mocks.auth.currentUser, mocks.googleCredential.mock.results[0].value);
    expect(mocks.unregister).toHaveBeenCalledWith(user.uid);
    expect(mocks.deleteUser).toHaveBeenCalledWith(mocks.auth.currentUser);
    expect(mocks.nativeSignOut).toHaveBeenCalledOnce();
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('account creation and provider sign-in follow-up failures', () => {
  it('returns the created account when verification delivery fails so the banner can retry', async () => {
    mocks.sendVerification.mockRejectedValue({ code: 'auth/network-request-failed' });
    mocks.brandedVerification.mockRejectedValue(new Error('Mail service unavailable'));
    await expect(signUp(user.email, 'password123', user.displayName)).resolves.toBe(credential);
    expect(mocks.profile).toHaveBeenCalled();
    expect(mocks.markEmailSent).not.toHaveBeenCalled();
  });

  it('does not fail a created account when its profile cannot be updated yet', async () => {
    mocks.updateProfile.mockRejectedValue(new Error('Network unavailable'));
    mocks.profile.mockRejectedValue(new Error('Email verification required'));
    await expect(signUp(user.email, 'password123', user.displayName)).resolves.toBe(credential);
    expect(mocks.markEmailSent).toHaveBeenCalledWith(user.uid);
  });

  it('does not record delivery for a branded send that did not send email', async () => {
    mocks.sendVerification.mockRejectedValue({ code: 'auth/unauthorized-continue-uri' });
    mocks.brandedVerification.mockResolvedValue({ success: true, emailSent: false });
    await signUp(user.email, 'password123', user.displayName);
    expect(mocks.markEmailSent).not.toHaveBeenCalled();
  });

  it('retains the original failure when account creation fails', async () => {
    const error = { code: 'auth/email-already-in-use' };
    mocks.createUser.mockRejectedValue(error);
    await expect(signUp(user.email, 'password123', user.displayName)).rejects.toBe(error);
    expect(mocks.sendVerification).not.toHaveBeenCalled();
    expect(mocks.profile).not.toHaveBeenCalled();
  });

  it('returns a successful Google sign-in even during a Firestore outage', async () => {
    mocks.profile.mockRejectedValue(new Error('Network unavailable'));
    await expect(signInWithGoogle()).resolves.toBe(credential);
  });
});

describe('verification email continuation', () => {
  it('uses the public HTTPS app URL for native WebViews', async () => {
    mocks.native.mockReturnValue(true);
    vi.stubGlobal('window', { location: { protocol: 'capacitor:', origin: 'capacitor://localhost' } });
    await sendAccountEmailVerification(user as never);
    expect(mocks.sendVerification).toHaveBeenCalledWith(user, {
      url: 'https://app.kandilo.org/?authAction=verify-email', handleCodeInApp: false,
    });
  });

  it('preserves the browser origin for supported local development', async () => {
    vi.stubGlobal('window', { location: { protocol: 'http:', origin: 'http://localhost:3000' } });
    await sendAccountEmailVerification(user as never);
    expect(mocks.sendVerification.mock.calls[0][1].url).toBe('http://localhost:3000/?authAction=verify-email');
  });

  it('does not bypass Firebase delivery rate limits through the branded service', async () => {
    const error = { code: 'auth/too-many-requests' };
    mocks.sendVerification.mockRejectedValue(error);
    await expect(sendAccountEmailVerification(user as never)).rejects.toBe(error);
    expect(mocks.brandedVerification).not.toHaveBeenCalled();
  });
});
