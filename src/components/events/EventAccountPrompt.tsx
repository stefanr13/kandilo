import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import { firebaseAuthErrorCode, sendAccountEmailVerification } from '../../lib/auth';
import { getEmailVerificationSendState, markEmailVerificationEmailSent } from '../../lib/emailVerificationThrottle';

const AuthScreen = lazy(() => import('../AuthScreen'));

export default function EventAccountPrompt({ user }: { user?: User | null }) {
  const [showSignIn, setShowSignIn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [now, setNow] = useState(Date.now);
  const pending = useRef(false);
  const sendState = user ? getEmailVerificationSendState(user.uid, now) : null;
  useEffect(() => {
    if (!user || user.emailVerified || sendState?.canSend) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [user?.uid, user?.emailVerified, sendState?.canSend]);
  const verify = async (send: boolean) => {
    if (!user || pending.current) return;
    if (send && !getEmailVerificationSendState(user.uid).canSend) {
      setNow(Date.now()); setMessage('Please wait before requesting another verification email.'); return;
    }
    pending.current = true; setBusy(true); setMessage('');
    try {
      if (send) {
        const result = await sendAccountEmailVerification(user);
        if (result.alreadyVerified) {
          await user.reload(); await user.getIdToken(true);
          setMessage(user.emailVerified ? '' : 'Your email is not verified yet.');
        } else if (result.emailSent) {
          markEmailVerificationEmailSent(user.uid); setNow(Date.now());
          setMessage('Verification email sent. Check your inbox.');
        } else setMessage('The verification email could not be sent. Please try again.');
      } else {
        await user.reload();
        await user.getIdToken(true);
        setMessage(user.emailVerified ? '' : 'Your email is not verified yet.');
      }
    } catch (error) { setMessage(firebaseAuthErrorCode(error) === 'auth/too-many-requests' ? 'Please wait before requesting another verification email.' : 'Unable to verify your email right now. Please try again.'); }
    finally { pending.current = false; setBusy(false); }
  };
  if (!user || user.isAnonymous) return (
    <div className="mt-4 rounded-2xl bg-gray-50 p-4 text-gray-900">
      <p className="text-sm font-semibold">Sign in to purchase and recover your tickets or make a campaign donation.</p>
      <button type="button" onClick={() => setShowSignIn(!showSignIn)} className="mt-3 rounded-xl bg-[#800000] px-4 py-3 text-sm font-bold text-white">
        {showSignIn ? 'Close sign in' : 'Sign in or create an account'}
      </button>
      {showSignIn && <Suspense fallback={<p>Loading sign in…</p>}><AuthScreen hideGuestOption onLogin={() => setShowSignIn(false)} contextMessage="Sign in to continue with this event." /></Suspense>}
    </div>
  );
  if (user.emailVerified) return null;
  return (
    <div className="mt-4 rounded-2xl bg-amber-50 p-4 text-gray-900">
      <p className="text-sm font-semibold">Verify your email before continuing.</p>
      <div className="mt-3 flex flex-wrap gap-3">
        <button type="button" disabled={busy || !sendState?.canSend} onClick={() => void verify(true)} className="rounded-xl bg-white px-4 py-3 font-bold disabled:opacity-50">{sendState?.canSend ? 'Send verification email' : `Send again in ${Math.max(1, Math.ceil((sendState?.remainingMs ?? 0) / 60_000))}m`}</button>
        <button type="button" disabled={busy} onClick={() => void verify(false)} className="rounded-xl bg-white px-4 py-3 font-bold">I’ve verified my email</button>
      </div>
      <p role="status" className="mt-2 text-sm">{message}</p>
    </div>
  );
}
