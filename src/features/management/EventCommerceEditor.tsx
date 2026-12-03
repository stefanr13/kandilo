import { useEffect, useRef, useState } from 'react';
import { collection, onSnapshot, query, where } from 'firebase/firestore';
import { db } from '../../lib/firebase/firestore';
import { callFunction } from '../../lib/api/client';
import { upsertEventTicketTier } from '../../lib/api/eventTickets';
import { subscribeToChurch } from '../../lib/db/churches';
import { donationCurrencyForChurchCountry } from '../../domain/church';

const empty = { id: '', name: '', description: '', amount: '25', capacity: '', perOrderLimit: '10', saleStartsAt: '', saleEndsAt: '', active: true };
const inputClass = 'mt-1 w-full rounded-xl bg-gray-50 px-4 py-3 text-sm font-semibold text-gray-950';
type Form = typeof empty;
function localDate(value: unknown): string {
  const date = value && typeof value === 'object' && 'toDate' in value && typeof value.toDate === 'function' ? value.toDate() as Date : null;
  return date && Number.isFinite(date.getTime()) ? new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16) : '';
}

export default function EventCommerceEditor({ eventId, churchId, kind }: { eventId: string; churchId: string; kind: 'tickets' | 'campaigns' }) {
  const [rows, setRows] = useState<Form[]>([]);
  const [form, setForm] = useState<Form>(empty);
  const [currency, setCurrency] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [rowsLoaded, setRowsLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [retry, setRetry] = useState(0);
  const pending = useRef(false);
  useEffect(() => {
    let active = true;
    setRows([]); setForm(empty); setCurrency(''); setMessage(''); setRowsLoaded(false); setLoadError('');
    const stopChurch = subscribeToChurch(churchId, (church) => {
      if (!active) return;
      setCurrency(church?.isActive ? donationCurrencyForChurchCountry(church.country) : '');
      if (!church?.isActive) setLoadError('This parish is not active.');
    }, () => { if (active) setLoadError('Unable to load parish currency.'); });
    const stopRows = onSnapshot(query(collection(db, kind === 'tickets' ? 'eventTicketTiers' : 'eventCampaigns'), where('eventId', '==', eventId)), (snapshot) => {
      if (!active) return;
      setRowsLoaded(true);
      setRows(snapshot.docs.map((doc) => {
      const row = doc.data();
      return { id: doc.id, name: String(row.name ?? row.title ?? ''), description: String(row.description ?? ''), amount: String(Number(row.priceCents ?? row.suggestedAmountCents ?? 0) / 100), capacity: row.capacity == null ? '' : String(row.capacity), perOrderLimit: String(row.perOrderLimit ?? 10), saleStartsAt: localDate(row.saleStartsAt), saleEndsAt: localDate(row.saleEndsAt), active: row.active === true };
      }));
    }, () => { if (active) setLoadError('Unable to load saved items. Retry before editing.'); });
    return () => { active = false; stopRows(); stopChurch(); };
  }, [eventId, churchId, kind, retry]);

  const save = async () => {
    if (pending.current || !currency || !rowsLoaded || loadError) return;
    const cents = Math.round(Number(form.amount) * 100);
    const capacity = form.capacity === '' ? null : Number(form.capacity);
    const limit = Number(form.perOrderLimit);
    const validAmount = form.amount.trim() !== '' && Number.isSafeInteger(cents)
      && (kind === 'tickets' ? cents === 0 || (cents >= 50 && cents <= 10_000_000) : cents >= 50 && cents <= 1_000_000);
    if (!form.name.trim() || !validAmount
      || (kind === 'tickets' && ((capacity !== null && (!Number.isInteger(capacity) || capacity < 0 || capacity > 1_000_000)) || !Number.isInteger(limit) || limit < 1 || limit > 50))) {
      setMessage(kind === 'tickets' ? 'Enter a name, a free (0) or paid price from 0.50 to 100,000, capacity from 0 to 1,000,000 or blank, and a purchase limit from 1 to 50.' : 'Enter a name and a suggested donation from 0.50 to 10,000.'); return;
    }
    if (form.saleStartsAt && form.saleEndsAt && form.saleStartsAt >= form.saleEndsAt) { setMessage('Sales must end after they start.'); return; }
    pending.current = true; setBusy(true); setMessage('');
    try {
      if (kind === 'tickets') await upsertEventTicketTier({ eventId, ...(form.id ? { tierId: form.id } : {}), name: form.name, description: form.description, priceCents: cents, currency, capacity, perOrderLimit: limit, saleStartsAt: form.saleStartsAt ? new Date(form.saleStartsAt).toISOString() : null, saleEndsAt: form.saleEndsAt ? new Date(form.saleEndsAt).toISOString() : null, active: form.active });
      else await callFunction('upsertEventCampaign', { eventId, ...(form.id ? { campaignId: form.id } : {}), title: form.name, description: form.description, suggestedAmountCents: cents, active: form.active });
      setForm(empty); setMessage('Saved.');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Unable to save. Please try again.'); }
    finally { pending.current = false; setBusy(false); }
  };
  const field = (key: keyof Form, value: string | boolean) => setForm((current) => ({ ...current, [key]: value }));
  return <div className="space-y-4 rounded-2xl border border-gray-100 p-4">
    {loadError && <div role="alert"><p>{loadError}</p><button type="button" disabled={busy} onClick={() => setRetry((value) => value + 1)} className="mt-2 font-bold underline disabled:opacity-50">Retry</button></div>}
    {!loadError && (!rowsLoaded || !currency) && <p role="status">Loading saved items…</p>}
    <fieldset disabled={busy || !currency || !rowsLoaded || Boolean(loadError)} className="space-y-4 disabled:opacity-60">
    <div className="flex items-center justify-between gap-3"><h4 className="font-black">{kind === 'tickets' ? 'Ticket tiers' : 'Donation campaigns'}</h4><button type="button" onClick={() => setForm(empty)} className="rounded-lg bg-gray-100 px-3 py-2 text-sm font-bold">New</button></div>
    {rows.length > 0 && <div className="divide-y divide-gray-100">{rows.map((row) => <button type="button" key={row.id} onClick={() => setForm(row)} className="flex w-full items-center justify-between gap-4 py-3 text-left text-sm"><span className="font-bold">{row.name}</span><span>{row.amount} {currency} · {row.active ? 'Active' : 'Hidden'}</span></button>)}</div>}
    <div className="grid gap-4 sm:grid-cols-2">
      <label className="text-xs font-bold">Name<input className={inputClass} maxLength={120} value={form.name} onChange={(event) => field('name', event.target.value)} /></label>
      <label className="text-xs font-bold">{kind === 'tickets' ? 'Price (0 for free)' : 'Suggested donation'} ({currency || 'loading currency'})<input className={inputClass} type="number" min={kind === 'tickets' ? 0 : 0.50} max={kind === 'tickets' ? 100000 : 10000} step="0.01" value={form.amount} onChange={(event) => field('amount', event.target.value)} /></label>
      {kind === 'tickets' && <>
        <label className="text-xs font-bold">Capacity (blank for unlimited)<input className={inputClass} type="number" min={0} max={1000000} step={1} value={form.capacity} onChange={(event) => field('capacity', event.target.value)} /></label>
        <label className="text-xs font-bold">Maximum per purchase<input className={inputClass} type="number" min={1} max={50} value={form.perOrderLimit} onChange={(event) => field('perOrderLimit', event.target.value)} /></label>
        <label className="text-xs font-bold">Sales start (local time)<input className={inputClass} type="datetime-local" value={form.saleStartsAt} onChange={(event) => field('saleStartsAt', event.target.value)} /></label>
        <label className="text-xs font-bold">Sales end (local time)<input className={inputClass} type="datetime-local" value={form.saleEndsAt} onChange={(event) => field('saleEndsAt', event.target.value)} /></label>
      </>}
    </div>
    <label className="block text-xs font-bold">Description<textarea className={inputClass} maxLength={kind === 'tickets' ? 500 : 3000} rows={3} value={form.description} onChange={(event) => field('description', event.target.value)} /></label>
    <label className="flex gap-2 text-sm font-semibold"><input type="checkbox" checked={form.active} onChange={(event) => field('active', event.target.checked)} />Active and visible</label>
    <button type="button" onClick={() => void save()} disabled={busy || !currency} className="rounded-xl bg-[#800000] px-5 py-3 text-sm font-bold text-white disabled:opacity-50">{busy ? 'Saving…' : form.id ? 'Save changes' : 'Create'}</button>
    </fieldset>
    <p role="status" className="text-sm text-[#800000]">{message}</p>
  </div>;
}
