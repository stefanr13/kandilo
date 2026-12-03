import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import type { EventCampaign, EventPortal } from '../../lib/eventPlatform/model';
import type { ChurchSummary } from '../../domain/church';
import { subscribeToChurch } from '../../lib/db/churches';
import { subscribeToUserChurchMembershipState, type ParishMembershipState } from '../../lib/db/memberships';
import { joinChurch } from '../../lib/api/churches';
import EventAccountPrompt from './EventAccountPrompt';

const GivingScreen = lazy(() => import('../GivingScreen'));

export default function EventCampaignDonation({ portal, campaign, user, onClose }: {
  portal: EventPortal; campaign: EventCampaign; user?: User | null; onClose: () => void;
}) {
  const [church, setChurch] = useState<ChurchSummary | null>(null);
  const [member, setMember] = useState<ParishMembershipState | null>(null);
  const [churchLoaded, setChurchLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const pending = useRef(false);
  const verified = Boolean(user && !user.isAnonymous && user.emailVerified);
  useEffect(() => {
    setMember(null); setChurch(null); setChurchLoaded(false); setLoadFailed(false); setMessage('');
    if (!user || !verified) return;
    let active = true;
    const fail = () => { if (active) setLoadFailed(true); };
    const stopChurch = subscribeToChurch(portal.churchId, (value) => { if (active) { setChurch(value); setChurchLoaded(true); } }, fail);
    const stopMember = subscribeToUserChurchMembershipState(user.uid, portal.churchId, (value) => { if (active) setMember(value); }, fail);
    return () => { active = false; stopChurch(); stopMember(); };
  }, [portal.churchId, user?.uid, verified, retry]);
  const join = async () => {
    if (pending.current || !verified || loadFailed || !church?.isActive || member !== 'missing') return;
    pending.current = true;
    setBusy(true); setMessage('');
    try { await joinChurch(portal.churchId); setMessage('Parish joined.'); }
    catch (error) { setMessage(error instanceof Error ? error.message : 'Unable to join this parish.'); }
    finally { pending.current = false; setBusy(false); }
  };
  return <div className="mt-5 overflow-hidden rounded-2xl border border-gray-200 bg-white text-gray-950">
    <div className="flex items-center justify-between gap-3 border-b border-gray-100 p-4"><h3 className="font-bold">{campaign.title}</h3><button type="button" onClick={onClose} className="rounded-lg bg-gray-100 px-3 py-2 font-bold">Close donation</button></div>
    <div className="p-4"><EventAccountPrompt user={user} />
      <p role="status" className="text-sm text-[#800000]">{message}</p>
      {verified && loadFailed && <div><p>Unable to load parish membership.</p><button type="button" onClick={() => setRetry((value) => value + 1)} className="mt-2 font-bold underline">Retry</button></div>}
      {verified && !loadFailed && (!churchLoaded || member === null) && <p>Loading parish membership…</p>}
      {verified && !loadFailed && churchLoaded && !church?.isActive && <p>This parish is not currently accepting donations.</p>}
      {verified && !loadFailed && church?.isActive && member === 'inactive' && <p>Your parish membership is not active. Contact parish staff before donating.</p>}
      {verified && !loadFailed && church?.isActive && member === 'missing' && <div><p className="text-sm">Campaign donations are available to parish members. Joining also adds this parish to your Kandilo account.</p><button type="button" disabled={busy} onClick={() => void join()} className="mt-3 rounded-xl bg-[#800000] px-4 py-3 text-sm font-bold text-white disabled:opacity-50">Join {church.name} to donate</button></div>}
    </div>
    {verified && !loadFailed && member === 'active' && church?.isActive && <Suspense fallback={<p className="p-4">Loading secure donation…</p>}><GivingScreen
      key={`${user!.uid}:${campaign.id}`} currentUser={user} activeChurchId={church.id}
      activeChurch={{ id: church.id, name: church.name, location: church.location, image: church.imageURL }}
      campaign={{ eventId: portal.id, id: campaign.id, title: campaign.title, suggestedAmountCents: campaign.suggestedAmountCents }}
    /></Suspense>}
  </div>;
}
