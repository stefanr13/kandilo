import { useCallback, useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import { openExternalUrl } from '../../app/native';
import { APP_URL_OPENED_EVENT, type AppLocationSnapshot } from '../../app/navigation';
import { cancelEventTicketCheckout, createEventTicketCheckout, getEventTicketPurchase, type TicketPurchase } from '../../lib/api/eventTickets';
import { assertStripeCheckoutUrl } from '../../lib/giving/checkout';
import { clearTicketAttempt, createTicketRefreshGate, readTicketAttempt, ticketCheckoutFailureAllowsRecoveryLookup, ticketCheckoutReturnId, ticketSaleIsOpen, writeTicketAttempt } from '../../lib/eventPlatform/ticketCheckout';
import type { EventPortal, EventTicketTier } from '../../lib/eventPlatform/model';
import EventAccountPrompt from './EventAccountPrompt';

const pendingStatuses = new Set(['creating', 'pending', 'processing']);
const unresolvedStatuses = new Set([...pendingStatuses, 'payment_review_required']);
const money = (cents: number, currency: string) => new Intl.NumberFormat('en-CA', { style: 'currency', currency }).format(cents / 100);

function TicketCode({ ticket }: { ticket: TicketPurchase['tickets'][number] }) {
  const [image, setImage] = useState('');
  useEffect(() => {
    let canceled = false;
    setImage('');
    void import('qrcode').then((qr) => qr.toDataURL(ticket.qrToken, { width: 320, margin: 4, errorCorrectionLevel: 'M' }))
      .then((url) => { if (!canceled) setImage(url); }).catch(() => { /* Manual admission code remains available. */ });
    return () => { canceled = true; };
  }, [ticket.qrToken]);
  const usable = ticket.status === 'paid' || ticket.status === 'checked_in';
  return <div className="rounded-2xl bg-white p-5 text-center text-gray-950">
    <p className="text-xs font-bold uppercase">{ticket.status.replaceAll('_', ' ')}</p>
    {usable && <>
      {image && <img className="mx-auto my-3 w-52 max-w-full" src={image} alt="Ticket admission QR code" />}
      <p className="break-all font-mono text-lg font-bold">{ticket.manualCode}</p>
      <p className="mt-2 text-xs text-gray-500">Show this code at the gate. Keep it private.</p>
      {image && <a className="mt-3 inline-block rounded-xl bg-gray-100 px-4 py-3 text-sm font-bold" download={`kandilo-ticket-${ticket.manualCode}.png`} href={image}>Download QR</a>}
    </>}
    {!usable && <p className="mt-3 text-sm">This ticket cannot be used for admission.</p>}
  </div>;
}

export default function EventTickets({ portal, tiers, user, preview = false }: { portal: EventPortal; tiers: EventTicketTier[]; user?: User | null; preview?: boolean }) {
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [purchase, setPurchase] = useState<TicketPurchase | null>(null);
  const [purchases, setPurchases] = useState<Array<{ id: string; tierName: string; quantity: number; status: string }>>([]);
  const [purchaseId, setPurchaseId] = useState(() => ticketCheckoutReturnId(window.location.search));
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [pollEpoch, setPollEpoch] = useState(0);
  const [message, setMessage] = useState('');
  const [loadMessage, setLoadMessage] = useState('');
  const [now, setNow] = useState(Date.now);
  const inFlight = useRef(false);
  const selectedId = useRef(purchaseId);
  const refreshGate = useRef(createTicketRefreshGate());
  const loadedOlder = useRef(false);
  const scope = `${user?.uid ?? ''}:${portal.id}`;
  const activeScope = useRef(scope);
  activeScope.current = scope;
  useEffect(() => {
    activeScope.current = scope;
    return () => { activeScope.current = ''; refreshGate.current.invalidate(); };
  }, [scope]);
  const verified = !preview && Boolean(user && !user.isAnonymous && user.emailVerified);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const selectPurchase = (id: string | undefined) => {
    if (selectedId.current !== id) {
      selectedId.current = id;
      refreshGate.current.invalidate();
      setPurchase(null); setPurchaseId(id);
    }
    // Native Checkout may return to the same purchase after polling has ended.
    setPollEpoch((value) => value + 1);
  };

  const refresh = useCallback(async (targetId = selectedId.current) => {
    if (!verified) return;
    setRefreshing(true);
    await refreshGate.current.run(`${scope}:${targetId ?? ''}`,
      () => getEventTicketPurchase({ eventId: portal.id, purchaseId: targetId }),
      (result) => {
        if (activeScope.current !== scope || selectedId.current !== targetId) return;
        setPurchase(result.purchase);
        setPurchases((previous) => {
          const rows = [...new Map([...(result.purchases ?? []), ...previous].map((item) => [item.id, item])).values()];
          return rows.map((item) => item.id === result.purchase?.id ? { ...item, status: result.purchase.status } : result.purchases?.find((fresh) => fresh.id === item.id) ?? item);
        });
        if (!loadedOlder.current) setNextCursor(result.nextCursor ?? null);
        setLoadMessage('');
        if (result.purchase && !unresolvedStatuses.has(result.purchase.status)) {
          const attempt = readTicketAttempt(user!.uid, portal.id);
          if (attempt?.purchaseId === result.purchase.id) clearTicketAttempt(user!.uid, portal.id);
        }
      },
      (error) => {
        if (activeScope.current !== scope || selectedId.current !== targetId) return;
        const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
        if (targetId && code === 'functions/permission-denied') {
          setMessage('That purchase is not available for this account. Showing your purchases for this event.');
          selectPurchase(undefined);
        } else setLoadMessage('Unable to load your tickets. Use Refresh to try again.');
      });
    if (activeScope.current === scope) setRefreshing(refreshGate.current.isPending());
  }, [verified, user?.uid, portal.id, scope]);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const started = Date.now();
    const poll = async () => {
      await refresh();
      if (!stopped && verified && Date.now() - started < 120_000) timer = setTimeout(poll, 5000);
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [refresh, purchaseId, pollEpoch]);

  useEffect(() => {
    const receive = (event: Event) => {
      const snapshot = (event as CustomEvent<AppLocationSnapshot>).detail;
      const id = ticketCheckoutReturnId(snapshot.search);
      if (snapshot.pathname === `/e/${portal.id}` && id) selectPurchase(id);
    };
    window.addEventListener(APP_URL_OPENED_EVENT, receive);
    return () => window.removeEventListener(APP_URL_OPENED_EVENT, receive);
  }, [portal.id]);

  const buy = async (tier: Pick<EventTicketTier, 'id'>, recover = false) => {
    if (!verified || !user || inFlight.current) return;
    const previous = readTicketAttempt(user.uid, portal.id);
    const quantity = recover && previous ? previous.quantity : quantities[tier.id] ?? 1;
    // A changed cart must not replace an unresolved purchase. Reopen/recover it first.
    if (previous && (previous.tierId !== tier.id || previous.quantity !== quantity)) {
      setMessage('Finish or cancel your previous checkout before changing tickets. Recover it below or wait for its reservation to expire.');
      if (previous.purchaseId) selectPurchase(previous.purchaseId);
      return;
    }
    const attempt = previous ?? { requestId: crypto.randomUUID(), tierId: tier.id, quantity };
    writeTicketAttempt(user.uid, portal.id, attempt);
    inFlight.current = true;
    setBusy(true); setMessage('');
    try {
      const result = await createEventTicketCheckout({ eventId: portal.id, tierId: tier.id, quantity, requestId: attempt.requestId });
      writeTicketAttempt(user.uid, portal.id, { ...attempt, purchaseId: result.purchaseId });
      if (activeScope.current !== scope) return;
      selectPurchase(result.purchaseId);
      if (result.checkoutUrl) await openExternalUrl(assertStripeCheckoutUrl(result.checkoutUrl, 'Invalid payment link.'));
      else await refresh(result.purchaseId);
    } catch (error) {
      let recovered = false;
      if (ticketCheckoutFailureAllowsRecoveryLookup(error, Boolean(previous))) {
        try {
          // A previous network failure may have reserved tickets without returning
          // its ID. Resolve that exact request before discarding the saved cart.
          const recovery = await getEventTicketPurchase({ eventId: portal.id, requestId: attempt.requestId });
          if (readTicketAttempt(user.uid, portal.id)?.requestId === attempt.requestId) {
            if (recovery.purchase && unresolvedStatuses.has(recovery.purchase.status)) {
              writeTicketAttempt(user.uid, portal.id, { ...attempt, purchaseId: recovery.purchase.id });
            } else clearTicketAttempt(user.uid, portal.id);
          }
          if (activeScope.current === scope && recovery.purchase) {
            recovered = true;
            selectPurchase(recovery.purchase.id);
            await refresh(recovery.purchase.id);
          }
        } catch { /* Keep ambiguous attempts recoverable when the lookup fails. */ }
      }
      if (activeScope.current === scope) setMessage(recovered ? 'Your previous purchase was recovered below.' : error instanceof Error ? error.message : 'Unable to start checkout. Retry to recover the same purchase.');
    } finally { inFlight.current = false; if (activeScope.current === scope) setBusy(false); }
  };

  const cancel = async () => {
    if (!purchase || inFlight.current) return;
    inFlight.current = true; setBusy(true);
    try {
      const result = await cancelEventTicketCheckout({ eventId: portal.id, purchaseId: purchase.id });
      if (activeScope.current !== scope) return;
      if (['expired', 'failed'].includes(result.status)) {
        const attempt = user ? readTicketAttempt(user.uid, portal.id) : null;
        if (user && attempt?.purchaseId === purchase.id) clearTicketAttempt(user.uid, portal.id);
        setPurchase((current) => current?.id === purchase.id ? { ...current, status: result.status, checkoutUrl: null } : current);
        setPurchases((rows) => rows.map((row) => row.id === purchase.id ? { ...row, status: result.status } : row));
        setMessage('Checkout cancelled. You can choose tickets again.');
      }
      // Discard reads started before cancellation was confirmed.
      refreshGate.current.invalidate();
      await refresh();
    } catch (error) {
      if (activeScope.current === scope) setMessage(error instanceof Error ? error.message : 'Unable to cancel checkout. Please try again.');
    } finally { inFlight.current = false; if (activeScope.current === scope) setBusy(false); }
  };

  const continueCheckout = async () => {
    if (!purchase?.checkoutUrl || inFlight.current) return;
    inFlight.current = true; setBusy(true);
    try { await openExternalUrl(assertStripeCheckoutUrl(purchase.checkoutUrl, 'Invalid payment link.')); }
    catch { if (activeScope.current === scope) setMessage('Unable to open payment. Please try again.'); }
    finally { inFlight.current = false; if (activeScope.current === scope) setBusy(false); }
  };

  const loadOlder = async () => {
    if (!nextCursor || inFlight.current) return;
    inFlight.current = true; setBusy(true);
    try {
      const result = await getEventTicketPurchase({ eventId: portal.id, cursor: nextCursor });
      if (activeScope.current !== scope) return;
      loadedOlder.current = true;
      setPurchases((previous) => [...previous, ...(result.purchases ?? []).filter((item) => !previous.some((row) => row.id === item.id))]);
      setNextCursor(result.nextCursor ?? null);
    } catch { if (activeScope.current === scope) setMessage('Unable to load earlier purchases. Please try again.'); }
    finally { inFlight.current = false; if (activeScope.current === scope) setBusy(false); }
  };
  const attempt = user ? readTicketAttempt(user.uid, portal.id) : null;

  return <section id="tickets" className="event-ticket-panel rounded-[28px] bg-gray-950 p-6 text-white lg:p-8">
    <p className="text-[10px] font-black uppercase tracking-[0.24em] event-ticket-muted">Entry</p>
    <h2 className="mt-2 text-2xl font-black tracking-tight">Event tickets</h2>
    {!preview && <EventAccountPrompt key={user?.uid ?? 'guest'} user={user} />}
    {tiers.map((tier) => <div key={tier.id} className="flex flex-wrap items-center justify-between gap-4 border-b border-white/10 py-5">
      <div className="min-w-[min(100%,180px)] flex-1"><h3 className="font-bold">{tier.name}</h3><p className="mt-1 text-sm event-ticket-muted">{tier.description}</p><p className="mt-2 font-bold">{money(tier.priceCents, tier.currency)}</p></div>
      <label className="text-xs font-bold">Quantity<input disabled={busy} aria-label={`Quantity for ${tier.name}`} type="number" min={1} max={Math.min(50, tier.perOrderLimit)} value={quantities[tier.id] ?? 1} onChange={(event) => setQuantities({ ...quantities, [tier.id]: Number(event.target.value) })} className="mt-1 block w-20 rounded-lg bg-white p-2 text-gray-950 disabled:opacity-40" /></label>
      <button type="button" onClick={() => void buy(tier)} disabled={busy || !verified || !ticketSaleIsOpen(tier, portal.endsAt, now) || !Number.isInteger(quantities[tier.id] ?? 1) || (quantities[tier.id] ?? 1) < 1 || (quantities[tier.id] ?? 1) > Math.min(50, tier.perOrderLimit)} className="rounded-xl bg-white px-4 py-3 text-sm font-bold text-gray-950 disabled:opacity-40">{ticketSaleIsOpen(tier, portal.endsAt, now) ? tier.priceCents === 0 ? 'Get tickets' : 'Buy tickets' : 'Sales closed'}</button>
    </div>)}
    {tiers.length === 0 && <p className="mt-4 text-sm event-ticket-muted">No tickets are on sale yet.</p>}
    <p role="status" className="mt-4 text-sm event-ticket-notice">{message}</p>
    {loadMessage && <p role="status" className="mt-2 text-sm event-ticket-notice">{loadMessage}</p>}
    {verified && attempt && <button type="button" disabled={busy} onClick={() => void buy({ id: attempt.tierId }, true)} className="mt-3 rounded-xl event-ticket-outline px-4 py-3 text-sm font-bold disabled:opacity-40">Recover previous checkout</button>}
    {verified && <div className="mt-6">
      <div className="flex flex-wrap items-center justify-between gap-3"><h3 className="text-lg font-black">Your tickets</h3><button type="button" disabled={busy || refreshing} onClick={() => selectPurchase(selectedId.current)} className="rounded-xl event-ticket-outline px-4 py-2 text-sm font-bold disabled:opacity-40">{refreshing ? 'Refreshing…' : 'Refresh'}</button></div>
      {(purchases.length > 1 || (purchases.length > 0 && !purchase)) && <select disabled={busy || refreshing} aria-label="Select a ticket purchase" value={purchase?.id ?? ''} onChange={(event) => selectPurchase(event.target.value)} className="mt-3 w-full rounded-xl bg-white p-3 text-gray-950 disabled:opacity-40"><option value="" disabled>Select a purchase</option>{purchase && !purchases.some((item) => item.id === purchase.id) && <option value={purchase.id}>{purchase.tierName} · {purchase.quantity}</option>}{purchases.map((item) => <option key={item.id} value={item.id}>{item.tierName} · {item.quantity} · {item.status.replaceAll('_', ' ')}</option>)}</select>}
      {nextCursor && <button type="button" disabled={busy} onClick={() => void loadOlder()} className="mt-3 rounded-xl event-ticket-outline px-4 py-2 text-sm font-bold disabled:opacity-40">Earlier purchases</button>}
      {purchase && <div className="mt-4"><p className="text-sm font-bold">{purchase.quantity} × {purchase.tierName} · {money(purchase.totalCents, purchase.currency)}</p><p className="mt-2 text-sm event-ticket-muted">{purchase.status.replaceAll('_', ' ')}</p>
        {pendingStatuses.has(purchase.status) && <p className="mt-2 text-sm event-ticket-muted">Tickets appear after payment confirmation. Delayed payment methods may take longer. Refresh this page to check.</p>}
        {purchase.status === 'payment_review_required' && <p className="mt-2 text-sm event-ticket-notice">Your payment needs staff review. Contact the parish with your purchase reference: {purchase.id}. Do not pay again.</p>}
        {purchase.checkoutUrl && purchase.status === 'pending' && <button type="button" disabled={busy} onClick={() => void continueCheckout()} className="mt-3 rounded-xl bg-white px-4 py-3 text-sm font-bold text-gray-950 disabled:opacity-40">Continue checkout</button>}
        {['creating', 'pending'].includes(purchase.status) && <button type="button" disabled={busy} onClick={() => void cancel()} className="ml-3 mt-3 rounded-xl event-ticket-outline px-4 py-3 text-sm font-bold disabled:opacity-40">Cancel checkout</button>}
        <div className="mt-4 grid gap-4 sm:grid-cols-2">{purchase.tickets.map((ticket) => <TicketCode key={`${ticket.id}:${ticket.status}`} ticket={ticket} />)}</div>
      </div>}
      {!purchase && <p className="mt-3 text-sm event-ticket-muted">Your purchases for this event will appear here.</p>}
    </div>}
  </section>;
}
