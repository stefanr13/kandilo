import {
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendEmailVerification as firebaseSendEmailVerification,
  signOut as firebaseSignOut,
  signInWithPopup,
  signInWithCredential,
  GoogleAuthProvider,
  signInAnonymously,
  updateProfile,
  deleteUser,
  EmailAuthProvider,
  reauthenticateWithCredential,
  reauthenticateWithPopup,
  type User as FirebaseUser,
  type UserCredential,
} from 'firebase/auth';
import { Capacitor } from '@capacitor/core';
import type { Language } from '../types';
import { getLocalizedAuthError } from '../localization/extra';
import {
  sendEmailVerificationEmail as sendBrandedEmailVerification,
  sendPasswordResetEmail as sendBrandedPasswordReset,
} from './api/auth';
import { markEmailVerificationEmailSent } from './emailVerificationThrottle';
import { auth } from './firebase/auth';

const googleProvider = new GoogleAuthProvider();
const DEFAULT_APP_URL = 'https://app.kandilo.org';

function authActionUrl(mode: 'verify-email' | 'reset-password'): string {
  const origin =
    !Capacitor.isNativePlatform() && typeof window !== 'undefined' && /^https?:$/.test(window.location.protocol)
      ? window.location.origin
      : DEFAULT_APP_URL;
  return `${origin}/?authAction=${mode}`;
}

export async function sendAccountEmailVerification(user: FirebaseUser): Promise<{
  success: boolean;
  emailSent: boolean;
  alreadyVerified?: boolean;
}> {
  try {
    await firebaseSendEmailVerification(user, {
      url: authActionUrl('verify-email'),
      handleCodeInApp: false,
    });
    return { success: true, emailSent: true };
  } catch (error) {
    if (firebaseAuthErrorCode(error) === 'auth/too-many-requests') {
      throw error;
    }
    console.warn('Firebase Auth email verification unavailable; falling back to branded email:', error);
  }

  return sendBrandedEmailVerification();
}

export function firebaseAuthErrorCode(error: unknown): string {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : '';
}

export async function signIn(email: string, password: string): Promise<UserCredential> {
  return signInWithEmailAndPassword(auth, email, password);
}

export async function signUp(
  email: string,
  password: string,
  displayName: string
): Promise<UserCredential> {
  const credential = await createUserWithEmailAndPassword(auth, email, password);
  // Once Auth creates the account, follow-up delivery/profile failures must not
  // tell the user to sign up again with an email that is already registered.
  await updateProfile(credential.user, { displayName }).catch((error) => {
    console.warn('Account created; display name update can be retried from Profile:', error);
  });
  await sendAccountEmailVerification(credential.user).then((result) => {
    if (result.emailSent) markEmailVerificationEmailSent(credential.user.uid);
  }).catch((error) => {
    // The verification banner remains visible and provides a resend action.
    console.warn('Account created; email verification delivery will be retried:', error);
  });
  await import('./db/profile').then(({ createOrUpdateUserProfile }) => createOrUpdateUserProfile(credential.user.uid, {
    email,
    displayName,
    photoURL: null,
  })).catch((error) => {
    // The backend auth trigger also creates this profile. New email/password
    // users may not be able to client-write until their email is verified.
    console.warn('Deferred profile bootstrap until email verification:', error);
  });
  return credential;
}

export async function signInWithGoogle(): Promise<UserCredential> {
  const credential = Capacitor.isNativePlatform()
    ? await signInWithCredential(auth, await nativeGoogleCredential())
    : await signInWithPopup(auth, googleProvider);
  await import('./db/profile').then(({ createOrUpdateUserProfile }) => createOrUpdateUserProfile(credential.user.uid, {
    email: credential.user.email ?? '',
    displayName: credential.user.displayName ?? 'User',
    photoURL: credential.user.photoURL,
  })).catch((error) => {
    // Profile creation is also owned by the Auth trigger. A temporary Firestore
    // outage should not turn a successful provider sign-in into a login error.
    console.warn('Signed in; profile bootstrap will be retried:', error);
  });
  return credential;
}

async function nativeGoogleCredential() {
  const { FirebaseAuthentication } = await import('@capacitor-firebase/authentication');
  const result = await FirebaseAuthentication.signInWithGoogle({ skipNativeAuth: true });
  const idToken = result.credential?.idToken;
  if (!idToken) {
    const error = new Error('Google sign-in did not return a valid credential. Please retry.');
    (error as Error & { code: string }).code = 'auth/invalid-credential';
    throw error;
  }
  // The native SDK only obtains the provider credential. Firebase JS remains
  // the single account/session used by Firestore, Functions and Storage.
  return GoogleAuthProvider.credential(idToken);
}

async function clearNativeAuth(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  await import('@capacitor-firebase/authentication')
    .then(({ FirebaseAuthentication }) => FirebaseAuthentication.signOut())
    .catch((error) => console.warn('Native provider session cleanup failed:', error));
}

export async function signInAsGuest(): Promise<UserCredential> {
  return signInAnonymously(auth);
}

export async function signOut(): Promise<void> {
  const uid = auth.currentUser?.uid;
  if (uid) {
    await import('./notifications').then(({ unregisterNotifications }) => unregisterNotifications(uid))
      .catch((error) => console.warn('Notification cleanup could not finish:', error));
  }
  await firebaseSignOut(auth);
  await clearNativeAuth();
  if (typeof window !== 'undefined') {
    window.location.replace('/');
  }
}

export async function deleteAccount(password: string): Promise<void> {
  const user = auth.currentUser;
  if (!user) throw new Error('Sign in before deleting your account.');
  if (user.providerData.some((provider) => provider.providerId === 'password')) {
    if (!user.email || !password) throw new Error('Enter your current password.');
    await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, password));
  } else if (user.providerData.some((provider) => provider.providerId === 'google.com')) {
    if (Capacitor.isNativePlatform()) {
      await reauthenticateWithCredential(user, await nativeGoogleCredential());
    } else {
      await reauthenticateWithPopup(user, googleProvider);
    }
  }
  await import('./notifications').then(({ unregisterNotifications }) => unregisterNotifications(user.uid))
    .catch((error) => console.warn('Notification cleanup deferred to account deletion:', error));
  // Firebase enforces recent authentication. The deletion trigger owns cleanup;
  // donation and official receipt records are retained under the privacy policy.
  await deleteUser(user);
  await clearNativeAuth();
  if (typeof window !== 'undefined') window.location.replace('/');
}

export async function resetPassword(email: string): Promise<void> {
  await sendBrandedPasswordReset(email);
}

export function getFirebaseAuthError(code: string, language: Language = 'English'): string {
  return getLocalizedAuthError(code, language);
}
