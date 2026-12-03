import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import { deleteEventPerformer, deleteEventScheduleItem, upsertEventPerformer, upsertEventScheduleItem } from '../../lib/api/eventProgram';
import { subscribeToAdminEventProgram } from '../../lib/db/eventPlatform';
import type { EventPerformer, EventPortal, EventScheduleItem } from '../../lib/eventPlatform/model';

const fieldClass = 'w-full rounded-xl border border-gray-200 bg-white px-3 py-3 text-sm';
const buttonClass = 'inline-flex items-center gap-2 rounded-xl bg-gray-950 px-4 py-3 text-xs font-bold text-white disabled:opacity-40';
const emptyPerformer = { id: '', name: '', subtitle: '', description: '', imageURL: '', links: '', published: false };
const emptySchedule = { id: '', title: '', description: '', startTime: '', endTime: '', stage: '', location: '', imageURL: '', performerIds: [] as string[], published: false };

export function localDateTime(date: Date): string {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export default function EventProgramEditor({ portal }: { portal: EventPortal }) {
  const [performers, setPerformers] = useState<EventPerformer[]>([]);
  const [schedule, setSchedule] = useState<EventScheduleItem[]>([]);
  const [performer, setPerformer] = useState(emptyPerformer);
  const [item, setItem] = useState(emptySchedule);
  const [loading, setLoading] = useState({ schedule: true, performers: true });
  const [loadError, setLoadError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const pending = useRef(false);

  useEffect(() => {
    setLoadError(''); setLoading({ schedule: true, performers: true });
    return subscribeToAdminEventProgram(portal.id,
      (rows) => { setSchedule(rows); setLoading((state) => ({ ...state, schedule: false })); },
      (rows) => { setPerformers(rows); setLoading((state) => ({ ...state, performers: false })); },
      () => { setLoadError('The event program could not be loaded. Retry before making changes.'); setLoading({ schedule: false, performers: false }); });
  }, [portal.id, reload]);

  async function run(work: () => Promise<unknown>, success: string) {
    if (pending.current || loadError) return;
    pending.current = true; setBusy(true); setMessage('');
    try { await work(); setMessage(success); }
    catch (error) { setMessage(error instanceof Error ? error.message : 'The change could not be saved. Please retry.'); }
    finally { pending.current = false; setBusy(false); }
  }

  function savePerformer(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      await upsertEventPerformer({ eventId: portal.id, ...(performer.id ? { itemId: performer.id } : {}), name: performer.name.trim(),
        subtitle: performer.subtitle.trim(), description: performer.description.trim(), imageURL: performer.imageURL.trim(),
        links: performer.links.split('\n').map((link) => link.trim()).filter(Boolean), published: performer.published });
      setPerformer(emptyPerformer);
    }, 'Performer saved.');
  }

  function saveSchedule(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      const start = new Date(item.startTime); const end = new Date(item.endTime);
      if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end || start < portal.startsAt || end > portal.endsAt) {
        throw new Error('Choose ordered schedule times within the saved event dates.');
      }
      await upsertEventScheduleItem({ eventId: portal.id, ...(item.id ? { itemId: item.id } : {}), title: item.title.trim(),
        description: item.description.trim(), stage: item.stage.trim(), location: item.location.trim(), imageURL: item.imageURL.trim(),
        startTime: start.toISOString(), endTime: end.toISOString(), performerIds: item.performerIds, published: item.published });
      setItem(emptySchedule);
    }, 'Schedule item saved.');
  }

  if (loading.schedule || loading.performers) return <p className="flex items-center gap-2 text-sm"><Loader2 size={16} className="animate-spin" />Loading event program…</p>;
  if (loadError) return <div role="alert" className="space-y-3 text-sm"><p>{loadError}</p><button type="button" className={buttonClass} onClick={() => setReload((value) => value + 1)}>Retry</button></div>;
  return <div className="space-y-6">
    <p className="text-sm text-gray-500">Add performers, then schedule their appearances. Draft entries stay private. Times below use this device’s timezone: {Intl.DateTimeFormat().resolvedOptions().timeZone}.</p>
    {message && <p role="status" className="rounded-xl bg-amber-50 px-4 py-3 text-sm text-amber-900">{message}</p>}
    <fieldset disabled={busy || portal.status === 'archived'} className="grid gap-6 xl:grid-cols-2 disabled:opacity-60">
      <section className="space-y-4 rounded-2xl bg-gray-50 p-4">
        <h4 className="font-black text-gray-900">Performers</h4>
        {performers.length === 0 && <p className="text-sm text-gray-500">No performers added.</p>}
        <ul className="space-y-2">{performers.map((row) => <li key={row.id} className="flex items-center gap-2 rounded-xl bg-white p-3">
          <div className="min-w-0 flex-1"><p className="truncate text-sm font-bold">{row.name}</p><p className="text-xs text-gray-500">{row.published ? 'Published' : 'Draft'}</p></div>
          <button type="button" aria-label={`Edit ${row.name}`} className="p-2" onClick={() => setPerformer({ ...row, links: row.links.join('\n') })}><Pencil size={16} /></button>
          <button type="button" aria-label={`Delete ${row.name}`} className="p-2 text-red-700" onClick={() => {
            if (window.confirm(`Delete performer “${row.name}”? Remove their schedule associations first.`)) void run(async () => {
              await deleteEventPerformer(portal.id, row.id); if (performer.id === row.id) setPerformer(emptyPerformer);
            }, 'Performer deleted.');
          }}><Trash2 size={16} /></button>
        </li>)}</ul>
        <form onSubmit={savePerformer} className="space-y-3">
          <h5 className="text-sm font-bold">{performer.id ? 'Edit performer' : 'Add performer'}</h5>
          <label className="block text-xs font-bold">Name<input className={fieldClass} required maxLength={160} value={performer.name} onChange={(e) => setPerformer({ ...performer, name: e.target.value })} /></label>
          <label className="block text-xs font-bold">Subtitle<input className={fieldClass} maxLength={200} value={performer.subtitle} onChange={(e) => setPerformer({ ...performer, subtitle: e.target.value })} /></label>
          <label className="block text-xs font-bold">Description<textarea className={fieldClass} maxLength={3000} value={performer.description} onChange={(e) => setPerformer({ ...performer, description: e.target.value })} /></label>
          <label className="block text-xs font-bold">Image URL (HTTPS)<input type="url" className={fieldClass} maxLength={2000} value={performer.imageURL} onChange={(e) => setPerformer({ ...performer, imageURL: e.target.value })} /></label>
          <label className="block text-xs font-bold">Links (HTTPS, one per line, up to five)<textarea className={fieldClass} maxLength={10005} value={performer.links} onChange={(e) => setPerformer({ ...performer, links: e.target.value })} /></label>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={performer.published} onChange={(e) => setPerformer({ ...performer, published: e.target.checked })} />Publish performer</label>
          <div className="flex gap-2"><button className={buttonClass} type="submit"><Plus size={15} />Save performer</button>
            {performer.id && <button type="button" onClick={() => setPerformer(emptyPerformer)} className="text-sm font-bold">Cancel edit</button>}</div>
        </form>
      </section>
      <section className="space-y-4 rounded-2xl bg-gray-50 p-4">
        <h4 className="font-black text-gray-900">Schedule</h4>
        {schedule.length === 0 && <p className="text-sm text-gray-500">No schedule items added.</p>}
        <ul className="space-y-2">{schedule.map((row) => <li key={row.id} className="flex items-center gap-2 rounded-xl bg-white p-3">
          <div className="min-w-0 flex-1"><p className="truncate text-sm font-bold">{row.title}</p><p className="text-xs text-gray-500">{row.startTime.toLocaleString()} · {row.published ? 'Published' : 'Draft'}</p></div>
          <button type="button" aria-label={`Edit ${row.title}`} className="p-2" onClick={() => setItem({ ...row, startTime: localDateTime(row.startTime), endTime: localDateTime(row.endTime) })}><Pencil size={16} /></button>
          <button type="button" aria-label={`Delete ${row.title}`} className="p-2 text-red-700" onClick={() => {
            if (window.confirm(`Delete schedule item “${row.title}”?`)) void run(async () => {
              await deleteEventScheduleItem(portal.id, row.id); if (item.id === row.id) setItem(emptySchedule);
            }, 'Schedule item deleted.');
          }}><Trash2 size={16} /></button>
        </li>)}</ul>
        <form onSubmit={saveSchedule} className="space-y-3">
          <h5 className="text-sm font-bold">{item.id ? 'Edit schedule item' : 'Add schedule item'}</h5>
          <label className="block text-xs font-bold">Title<input className={fieldClass} required maxLength={160} value={item.title} onChange={(e) => setItem({ ...item, title: e.target.value })} /></label>
          <label className="block text-xs font-bold">Starts<input type="datetime-local" className={fieldClass} required min={localDateTime(portal.startsAt)} max={localDateTime(portal.endsAt)} value={item.startTime} onChange={(e) => setItem({ ...item, startTime: e.target.value })} /></label>
          <label className="block text-xs font-bold">Ends<input type="datetime-local" className={fieldClass} required min={localDateTime(portal.startsAt)} max={localDateTime(portal.endsAt)} value={item.endTime} onChange={(e) => setItem({ ...item, endTime: e.target.value })} /></label>
          <label className="block text-xs font-bold">Stage<input className={fieldClass} maxLength={120} value={item.stage} onChange={(e) => setItem({ ...item, stage: e.target.value })} /></label>
          <label className="block text-xs font-bold">Location<input className={fieldClass} maxLength={180} value={item.location} onChange={(e) => setItem({ ...item, location: e.target.value })} /></label>
          <label className="block text-xs font-bold">Description<textarea className={fieldClass} maxLength={3000} value={item.description} onChange={(e) => setItem({ ...item, description: e.target.value })} /></label>
          <label className="block text-xs font-bold">Image URL (HTTPS)<input type="url" className={fieldClass} maxLength={2000} value={item.imageURL} onChange={(e) => setItem({ ...item, imageURL: e.target.value })} /></label>
          {performers.length > 0 && <fieldset className="space-y-2"><legend className="mb-2 text-xs font-bold">Performers</legend>{performers.map((row) => <label key={row.id} className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={item.performerIds.includes(row.id)} onChange={(e) => setItem({ ...item, performerIds: e.target.checked ? [...item.performerIds, row.id] : item.performerIds.filter((id) => id !== row.id) })} />{row.name}{!row.published ? ' (draft)' : ''}
          </label>)}</fieldset>}
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={item.published} onChange={(e) => setItem({ ...item, published: e.target.checked })} />Publish schedule item</label>
          <div className="flex gap-2"><button className={buttonClass} type="submit"><Plus size={15} />Save schedule item</button>
            {item.id && <button type="button" onClick={() => setItem(emptySchedule)} className="text-sm font-bold">Cancel edit</button>}</div>
        </form>
      </section>
    </fieldset>
  </div>;
}
