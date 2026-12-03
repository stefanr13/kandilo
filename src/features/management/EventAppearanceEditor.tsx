import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { collection, getDocs, limit, query, where } from 'firebase/firestore';
import { ArrowDown, ArrowUp, ImagePlus, Loader2, Monitor, Smartphone } from 'lucide-react';
import type { EventPortalData } from '../../hooks/useEventPortal';
import type { EventPortal } from '../../lib/eventPlatform/model';
import { DEFAULT_EVENT_APPEARANCE, normalizeEventAppearance, validateEventAppearance, eventImageUrl, type EventAppearance, type EventSection } from '../../lib/eventPlatform/appearance';
import { uploadEventGraphic } from '../../lib/eventPlatform/graphics';
import { callFunction } from '../../lib/api/client';
import { db } from '../../lib/firebase/firestore';
import { mapEventCampaign, mapEventMenuItem, mapEventPerformer, mapEventScheduleItem, mapEventTicketTier } from '../../lib/db/eventPlatform';
import '../../components/events/appearance.css';

const Preview = lazy(() => import('../../components/events/EventPortalScreen').then((module) => ({ default: module.EventPortalView })));
const names: Record<EventSection, string> = { tickets: 'Tickets', schedule: 'Schedule', foodDrink: 'Food & drink', campaigns: 'Campaigns', info: 'Venue' };
const presets = [
  { name: 'Parish classic', colors: ['#800000', '#f6f3ee', '#ffffff', '#111827', '#030712'], font: 'modern' },
  { name: 'Garden festival', colors: ['#245c43', '#f3f6ed', '#ffffff', '#163c2e', '#163c2e'], font: 'classic' },
  { name: 'Summer blue', colors: ['#225ca1', '#f0f6ff', '#ffffff', '#163658', '#163658'], font: 'modern' },
  { name: 'Evening gold', colors: ['#e8ba68', '#171717', '#262626', '#171717', '#353027'], font: 'classic' },
] as const;
const colorKeys = ['accentColor', 'backgroundColor', 'surfaceColor', 'heroColor', 'ticketColor'] as const;
const colorLabels = ['Buttons', 'Page background', 'Section background', 'Banner background', 'Ticket section'];
const field = 'mt-1 w-full rounded-xl border border-gray-200 bg-white px-3 py-2.5 text-sm font-medium text-gray-950';

export default function EventAppearanceEditor({ portal, onDirtyChange }: { portal: EventPortal; onDirtyChange?: (dirty: boolean) => void }) {
  const [draft, setDraft] = useState(() => normalizeEventAppearance(portal.appearance));
  const [hero, setHero] = useState(portal.heroImageURL);
  const [revision, setRevision] = useState(portal.appearanceRevision ?? 0);
  const [baseline, setBaseline] = useState(() => JSON.stringify([normalizeEventAppearance(portal.appearance), portal.heroImageURL]));
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState('');
  const [message, setMessage] = useState('');
  const [mobile, setMobile] = useState(false);
  const [previewWidth, setPreviewWidth] = useState(390);
  const [content, setContent] = useState<Omit<EventPortalData, 'portal'>>({ ticketTiers: [], scheduleItems: [], performers: [], menuItems: [], campaigns: [], announcements: [], loading: false, error: '' });
  const [previewError, setPreviewError] = useState('');
  const active = useRef(true);
  const previewRef = useRef<HTMLDivElement>(null);
  const previewFrameRef = useRef<HTMLDivElement>(null);
  const pending = useRef(false);
  const dirty = JSON.stringify([draft, hero]) !== baseline;
  const conflict = (portal.appearanceRevision ?? 0) !== revision;
  const locked = busy || Boolean(uploading) || portal.status === 'archived';
  useEffect(() => {
    const frame = previewFrameRef.current;
    if (!frame) return;
    const observer = new ResizeObserver(([entry]) => setPreviewWidth(entry.contentRect.width));
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);
  useEffect(() => { onDirtyChange?.(dirty); return () => onDirtyChange?.(false); }, [dirty, onDirtyChange]);
  useEffect(() => {
    active.current = true;
    const collections = ['eventTicketTiers', 'eventScheduleItems', 'eventPerformers', 'eventMenuItems', 'eventCampaigns'];
    let stopped = false;
    void Promise.all(collections.map((name) => getDocs(query(collection(db, name), where('eventId', '==', portal.id), limit(500)))))
      .then(([tiers, schedule, performers, menu, campaigns]) => {
        if (stopped) return;
        setContent({ ticketTiers: tiers.docs.map(mapEventTicketTier).filter((row) => row.active).sort((a, b) => a.priceCents - b.priceCents),
          scheduleItems: schedule.docs.map(mapEventScheduleItem).filter((row) => row.published).sort((a, b) => a.startTime.getTime() - b.startTime.getTime()),
          performers: performers.docs.map(mapEventPerformer).filter((row) => row.published),
          menuItems: menu.docs.map(mapEventMenuItem).filter((row) => row.available).sort((a, b) => a.sortOrder - b.sortOrder),
          campaigns: campaigns.docs.map(mapEventCampaign).filter((row) => row.active), announcements: [], loading: false, error: '' });
      }).catch(() => { if (!stopped) setPreviewError('Some event content could not be loaded. The preview still shows your design settings.'); });
    return () => { stopped = true; active.current = false; };
  }, [portal.id]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const change = <K extends keyof EventAppearance>(key: K, value: EventAppearance[K]) => setDraft((current) => ({ ...current, [key]: value }));
  const reload = () => {
    const next = normalizeEventAppearance(portal.appearance);
    setDraft(next); setHero(portal.heroImageURL); setRevision(portal.appearanceRevision ?? 0);
    setBaseline(JSON.stringify([next, portal.heroImageURL])); setMessage('Saved appearance restored.');
  };
  const upload = async (file: File | undefined, kind: 'banner' | 'logo') => {
    if (!file || pending.current) return;
    pending.current = true; setUploading(kind); setMessage('');
    try {
      const url = await uploadEventGraphic(portal.churchId, portal.id, file, kind);
      if (active.current) { if (kind === 'banner') setHero(url); else change('logoURL', url); setMessage('Image ready. Save appearance to apply it to the festival page.'); }
    } catch (error) { if (active.current) setMessage(error instanceof Error ? error.message : 'Upload failed. Please retry.'); }
    finally { pending.current = false; if (active.current) setUploading(''); }
  };
  const save = async () => {
    if (pending.current || locked) return;
    pending.current = true; setBusy(true); setMessage('');
    try {
      const emulator = import.meta.env.VITE_USE_FIREBASE_EMULATORS === 'true';
      const appearance = validateEventAppearance(draft, emulator);
      const heroImageURL = eventImageUrl(hero, emulator);
      const result = await callFunction<{ eventId: string; expectedRevision: number; appearance: EventAppearance; heroImageURL: string }, { revision: number }>(
        'saveEventAppearance', { eventId: portal.id, expectedRevision: revision, appearance, heroImageURL });
      if (active.current) {
        setDraft(appearance); setHero(heroImageURL); setRevision(result.revision); setBaseline(JSON.stringify([appearance, heroImageURL]));
        setMessage(portal.status === 'published' ? 'Appearance saved. The live page will update shortly.' : 'Appearance saved to this draft.');
      }
    } catch (error) { if (active.current) setMessage(error instanceof Error ? error.message : 'Unable to save. Your changes are still here; please retry.'); }
    finally { pending.current = false; if (active.current) setBusy(false); }
  };
  const move = (index: number, direction: -1 | 1) => {
    const order = [...draft.sectionOrder];
    [order[index], order[index + direction]] = [order[index + direction], order[index]];
    change('sectionOrder', order);
  };

  return <div className="event-appearance-editor">
    <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
      <div><h3 className="text-2xl font-black tracking-tight text-gray-950">Festival appearance</h3><p className="mt-2 text-sm text-gray-500">Make it your parish’s festival. Changes stay in this preview until you save.</p><button type="button" onClick={() => previewRef.current?.scrollIntoView({ block: 'start' })} className="mt-2 text-xs font-bold underline">View preview</button></div>
      <button type="button" disabled={locked || !dirty || conflict} onClick={() => void save()} className="flex min-h-11 items-center gap-2 rounded-xl bg-[#800000] px-5 text-sm font-bold text-white disabled:opacity-40">{busy && <Loader2 size={16} className="animate-spin" />}{busy ? 'Saving…' : 'Save appearance'}</button>
    </div>
    {portal.status === 'archived' && <p className="mb-4 text-sm text-gray-600">Archived events are read-only.</p>}
    {conflict && <div className="mb-4 rounded-xl bg-amber-50 p-4 text-sm text-amber-900">The saved design changed in another session. Reload it before saving to avoid overwriting another administrator’s work.<button type="button" disabled={locked} onClick={reload} className="ml-2 font-bold underline">Reload saved design</button></div>}
    <p role="status" className="mb-4 text-sm font-semibold text-[#800000]">{uploading ? `Uploading ${uploading}…` : message}</p>
    <div className="event-appearance-layout grid items-start gap-7">
      <fieldset disabled={locked} className="min-w-0 space-y-6 disabled:opacity-60">
        <div><h4 className="text-sm font-bold">Start with a theme</h4><div className="mt-3 grid grid-cols-2 gap-2">{presets.map((preset) => <button key={preset.name} type="button" onClick={() => setDraft((current) => ({ ...current, ...Object.fromEntries(colorKeys.map((key, index) => [key, preset.colors[index]])), headingFont: preset.font }))} className="rounded-xl border border-gray-200 px-3 py-3 text-left text-xs font-bold hover:border-gray-500"><span className="mb-2 flex gap-1" aria-hidden="true">{preset.colors.slice(0, 4).map((color, index) => <span key={index} className="h-5 w-5 rounded-full border border-black/10" style={{ background: color }} />)}</span>{preset.name}</button>)}</div></div>
        <div className="space-y-4 border-t border-gray-100 pt-5"><h4 className="text-sm font-bold">Images</h4><p className="text-xs text-gray-500">JPG, PNG, or WebP, up to 10 MB. Images are resized automatically. Use a transparent PNG or WebP for your logo.</p>
          {(['banner', 'logo'] as const).map((kind) => <div key={kind} className="space-y-2">
            <label className="block text-sm font-bold">{kind === 'banner' ? 'Banner image' : 'Festival logo'}<input aria-label={`Upload ${kind}`} type="file" accept="image/jpeg,image/png,image/webp" className="mt-2 block w-full text-xs file:mr-3 file:rounded-lg file:border-0 file:bg-gray-100 file:px-3 file:py-2 file:font-bold" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ''; void upload(file, kind); }} /></label>
            {(kind === 'banner' ? hero : draft.logoURL) && <div className="flex items-center gap-3"><img key={kind === 'banner' ? hero : draft.logoURL} src={kind === 'banner' ? hero : draft.logoURL} alt={`${kind} preview`} referrerPolicy="no-referrer" className="h-14 w-24 rounded-lg bg-gray-100 object-contain" /><button type="button" className="text-xs font-bold underline" onClick={() => kind === 'banner' ? setHero('') : change('logoURL', '')}>Remove {kind}</button></div>}
            <details><summary className="cursor-pointer text-xs text-gray-500">Use an image link</summary><input aria-label={`${kind} image URL`} type="url" maxLength={2000} value={kind === 'banner' ? hero : draft.logoURL} placeholder="https://…" onChange={(event) => kind === 'banner' ? setHero(event.target.value) : change('logoURL', event.target.value)} className={field} /></details>
          </div>)}
          {draft.logoURL && <label className="block text-sm">Logo description<input value={draft.logoAlt} maxLength={120} onChange={(event) => change('logoAlt', event.target.value)} className={field} /></label>}
          {hero && <div className="space-y-3">{([['imagePositionX', 'Image focus · left to right'], ['imagePositionY', 'Image focus · top to bottom'], ['imageOverlay', 'Banner shading']] as const).map(([key, label]) => <label key={key} className="block text-xs font-bold">{label} · {draft[key]}%<input type="range" min={0} max={100} value={draft[key]} onChange={(event) => change(key, Number(event.target.value))} className="mt-2 block w-full accent-[#800000]" /></label>)}</div>}
        </div>
        <div className="space-y-3 border-t border-gray-100 pt-5"><h4 className="text-sm font-bold">Colors</h4><p className="text-xs text-gray-500">Text colors adjust automatically for readability.</p>{colorKeys.map((key, index) => <label key={key} className="flex items-center justify-between gap-3 text-xs font-bold">{colorLabels[index]}<span className="flex items-center gap-2"><input aria-label={`${colorLabels[index]} color`} type="color" value={/^#[a-f0-9]{6}$/i.test(draft[key]) ? draft[key] : DEFAULT_EVENT_APPEARANCE[key]} onChange={(event) => change(key, event.target.value)} className="h-9 w-10 cursor-pointer rounded border border-gray-200" /><input aria-label={`${colorLabels[index]} hex`} maxLength={7} value={draft[key]} onChange={(event) => change(key, event.target.value)} className="w-24 rounded-lg border border-gray-200 px-2 py-2 font-mono" /></span></label>)}</div>
        <div className="grid grid-cols-2 gap-3 border-t border-gray-100 pt-5">
          {([['headingFont', 'Headings', ['modern', 'classic']], ['cornerStyle', 'Corners', ['soft', 'square']], ['heroSize', 'Banner height', ['compact', 'standard', 'tall']], ['textAlign', 'Banner text', ['left', 'center']], ['layout', 'Page layout', ['columns', 'stacked']]] as const).map(([key, label, values]) => <label key={key} className="text-xs font-bold">{label}<select aria-label={label} value={draft[key]} onChange={(event) => change(key, event.target.value as never)} className={field}>{values.map((value) => <option key={value} value={value}>{value[0].toUpperCase() + value.slice(1)}</option>)}</select></label>)}
        </div>
        <details className="border-t border-gray-100 pt-5"><summary className="cursor-pointer text-sm font-bold">Banner and button text</summary><div className="mt-3 space-y-3">{([['eyebrow', 'Small banner label', 80], ['ticketLabel', 'Ticket button', 40], ['foodLabel', 'Food button', 40]] as const).map(([key, label, max]) => <label key={key} className="block text-xs font-bold">{label}<input className={field} maxLength={max} value={draft[key]} onChange={(event) => change(key, event.target.value)} /></label>)}</div></details>
        <div className="border-t border-gray-100 pt-5"><h4 className="text-sm font-bold">Section order</h4><p className="mt-1 text-xs text-gray-500">Move sections up or down. Enable tickets, food, and campaigns in their setup tabs.</p><ol className="mt-3 divide-y divide-gray-100">{draft.sectionOrder.map((section, index) => <li key={section} className="flex items-center gap-2 py-2 text-sm"><span className="flex-1">{names[section]}</span>{(section === 'schedule' || section === 'info') && <label className="mr-1 flex gap-1 text-xs"><input type="checkbox" aria-label={`Show ${names[section]}`} checked={section === 'schedule' ? draft.showSchedule : draft.showVenue} onChange={(event) => change(section === 'schedule' ? 'showSchedule' : 'showVenue', event.target.checked)} />Show</label>}<button type="button" aria-label={`Move ${names[section]} up`} disabled={index === 0} onClick={() => move(index, -1)} className="rounded-lg p-2 hover:bg-gray-100 disabled:opacity-25"><ArrowUp size={16} /></button><button type="button" aria-label={`Move ${names[section]} down`} disabled={index === draft.sectionOrder.length - 1} onClick={() => move(index, 1)} className="rounded-lg p-2 hover:bg-gray-100 disabled:opacity-25"><ArrowDown size={16} /></button></li>)}</ol></div>
        <div className="flex flex-wrap gap-4 text-xs font-bold"><button type="button" onClick={reload} className="underline">Discard changes</button><button type="button" onClick={() => setDraft({ ...DEFAULT_EVENT_APPEARANCE, logoURL: draft.logoURL, logoAlt: draft.logoAlt })} className="underline">Reset styling</button></div>
        <button type="button" disabled={locked || !dirty || conflict} onClick={() => void save()} className="min-h-11 w-full rounded-xl bg-[#800000] px-4 text-sm font-bold text-white disabled:opacity-40">{busy ? 'Saving…' : 'Save appearance'}</button>
      </fieldset>
      <div ref={previewRef} className="event-appearance-preview min-w-0"><div className="mb-3 flex flex-wrap items-center justify-between gap-2"><p className="flex items-center gap-2 text-sm font-bold"><ImagePlus size={16} />Live preview {dirty && <span className="text-xs font-normal text-gray-500">· Unsaved</span>}</p><div className="flex gap-1"><button type="button" aria-label="Desktop preview" aria-pressed={!mobile} onClick={() => setMobile(false)} className={`rounded-lg p-2 ${!mobile ? 'bg-gray-900 text-white' : 'bg-gray-100'}`}><Monitor size={18} /></button><button type="button" aria-label="Mobile preview" aria-pressed={mobile} onClick={() => setMobile(true)} className={`rounded-lg p-2 ${mobile ? 'bg-gray-900 text-white' : 'bg-gray-100'}`}><Smartphone size={18} /></button></div></div>
        {previewError && <p className="mb-3 text-xs text-amber-800">{previewError}</p>}
        <div ref={previewFrameRef} className="max-h-[800px] overflow-auto rounded-2xl bg-gray-100 p-2"><div className="festival-preview mx-auto" style={{ width: mobile ? 390 : 1080, zoom: Math.min(1, previewWidth / (mobile ? 390 : 1080)) }} inert>
          <Suspense fallback={<p className="p-8 text-sm">Loading preview…</p>}><Preview slug={portal.slug} preview data={{ ...content, portal: { ...portal, heroImageURL: hero, appearance: normalizeEventAppearance(draft) } }} /></Suspense>
        </div></div><p className="mt-2 text-xs text-gray-500">Preview only; purchases, donations, and orders are disabled.</p>
      </div>
    </div>
  </div>;
}
