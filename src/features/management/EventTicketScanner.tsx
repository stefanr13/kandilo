import { useEffect, useRef, useState } from 'react';
import { Camera, Loader2, ScanLine, X } from 'lucide-react';
import { scanEventTicket } from '../../lib/api/eventPlatform';
import { normalizeTicketCode, startTicketCamera } from '../../lib/eventPlatform/ticketCamera';

type ScanResult = Awaited<ReturnType<typeof scanEventTicket>>;

export default function EventTicketScanner({ eventId, enabled }: { eventId: string; enabled: boolean }) {
  const [code, setCode] = useState('');
  const [deviceId, setDeviceId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [result, setResult] = useState<ScanResult | null>(null);
  const [message, setMessage] = useState('');
  const video = useRef<HTMLVideoElement>(null);
  const pending = useRef(false);
  const scope = useRef(0);

  useEffect(() => {
    scope.current += 1;
    setCode(''); setResult(null); setMessage(''); setCameraOpen(false);
    return () => { scope.current += 1; };
  }, [eventId, enabled]);

  async function scan(rawCode: string, confirmReEntry = false) {
    const ticketCode = normalizeTicketCode(rawCode);
    if (pending.current || !enabled || !ticketCode) return;
    const currentScope = scope.current;
    pending.current = true;
    setSubmitting(true); setMessage(''); setResult(null);
    try {
      const next = await scanEventTicket({ eventId, code: ticketCode, deviceId: deviceId.trim() || undefined, confirmReEntry });
      if (currentScope !== scope.current) return;
      setResult(next);
      if (next.admitted) setCode('');
      setMessage(next.reason);
    } catch (error) {
      if (currentScope === scope.current) {
        setMessage(error instanceof Error ? error.message : 'Ticket validation failed. Please retry.');
      }
    } finally {
      pending.current = false;
      setSubmitting(false);
    }
  }

  useEffect(() => {
    if (!cameraOpen || !enabled || !video.current) return;
    const stop = startTicketCamera({
      video: video.current,
      onCode: (value) => { setCode(value); setCameraOpen(false); void scan(value); },
      onError: (error) => { setMessage(error); setCameraOpen(false); },
    });
    const hideCamera = () => { if (document.visibilityState !== 'visible') setCameraOpen(false); };
    document.addEventListener('visibilitychange', hideCamera);
    return () => { stop(); document.removeEventListener('visibilitychange', hideCamera); };
    // Each opening deliberately captures a single code with the current gate.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cameraOpen, eventId, enabled]);

  return <div className="rounded-2xl bg-gray-50 p-4">
    <div className="flex items-center justify-between gap-3">
      <div><h4 className="text-sm font-black uppercase tracking-widest text-gray-900">Ticket scanner</h4>
        <p className="mt-1 text-xs font-bold text-gray-500">Scan one ticket at a time or enter its manual code.</p></div>
      <ScanLine className="text-[#800000]" size={22} />
    </div>
    {cameraOpen && <div className="relative mt-4 overflow-hidden rounded-xl bg-black">
      <video ref={video} muted playsInline aria-label="Ticket scanning camera" className="max-h-80 w-full object-contain" />
      <button type="button" aria-label="Close camera" onClick={() => setCameraOpen(false)} className="absolute right-2 top-2 rounded-full bg-white p-2"><X size={18} /></button>
      <p className="px-3 py-2 text-xs text-white">Point the camera at a ticket QR. The camera stops after one capture.</p>
    </div>}
    <div className="mt-4 grid gap-3 md:grid-cols-[1fr_180px]">
      <input aria-label="Ticket QR or manual code" value={code} maxLength={256} disabled={submitting || cameraOpen}
        onChange={(event) => { setCode(event.target.value); setResult(null); setMessage(''); }} placeholder="Ticket QR or manual code"
        className="rounded-xl border-none bg-white px-3 py-3 text-xs font-bold" />
      <input aria-label="Gate or device name" value={deviceId} maxLength={80} disabled={submitting || cameraOpen}
        onChange={(event) => setDeviceId(event.target.value)} placeholder="Gate/device"
        className="rounded-xl border-none bg-white px-3 py-3 text-xs font-bold" />
    </div>
    <div className="mt-3 flex flex-wrap gap-2">
      <button type="button" onClick={() => { setMessage(''); setResult(null); setCameraOpen(true); }} disabled={!enabled || submitting || cameraOpen}
        className="flex h-10 items-center gap-2 rounded-xl bg-[#800000] px-4 text-xs font-bold text-white disabled:opacity-40"><Camera size={16} />Open camera</button>
      <button type="button" onClick={() => void scan(code)} disabled={!enabled || submitting || cameraOpen || !normalizeTicketCode(code)}
        className="flex h-10 items-center gap-2 rounded-xl bg-gray-950 px-4 text-xs font-bold text-white disabled:opacity-40">
        {submitting ? <Loader2 size={14} className="animate-spin" /> : <ScanLine size={14} />}Validate code</button>
      {result?.requiresStaffConfirmation && !result.admitted && <button type="button" onClick={() => void scan(code, true)}
        disabled={!enabled || submitting || cameraOpen || !normalizeTicketCode(code)}
        className="h-10 rounded-xl bg-[#800000] px-4 text-xs font-bold text-white disabled:opacity-40">Confirm re-entry</button>}
    </div>
    {!enabled && <p className="mt-3 text-xs font-black text-amber-700">Publish this event with gate scanning enabled before scanning tickets.</p>}
    {message && <div role="status" className={`mt-4 rounded-xl px-4 py-3 text-xs font-bold ${result?.admitted ? 'bg-green-50 text-green-700' : 'bg-amber-50 text-amber-900'}`}>
      {result ? `${result.admitted ? 'Admitted' : 'Not admitted'} · ` : ''}{message}{result ? ` · Scans: ${result.scanCount}` : ''}
    </div>}
  </div>;
}
