import { ArrowLeft, CalendarDays } from 'lucide-react';
import { motion } from 'motion/react';
import type { EventPortal } from '../../lib/eventPlatform/model';
import { normalizeEventAppearance } from '../../lib/eventPlatform/appearance';

export default function EventHero({ portal, onBackToChurch, showBackToChurch = false }: {
  portal: EventPortal; onBackToChurch?: () => void; showBackToChurch?: boolean;
}) {
  const a = normalizeEventAppearance(portal.appearance);
  return <header className={`festival-hero festival-hero--${a.heroSize}`}>
    {portal.heroImageURL && <img key={portal.heroImageURL} src={portal.heroImageURL} alt="" referrerPolicy="no-referrer"
      className="festival-hero-photo" style={{ objectPosition: `${a.imagePositionX}% ${a.imagePositionY}%` }}
      onError={(event) => { event.currentTarget.style.display = 'none'; }} />}
    {portal.heroImageURL && <div className="festival-hero-shade" style={{ opacity: a.imageOverlay / 100 }} />}
    <div className="festival-hero-content">
      <div className="flex flex-wrap items-center gap-4">
        {showBackToChurch && <button type="button" onClick={onBackToChurch} className="festival-hero-badge flex min-h-11 items-center gap-2 px-4 text-xs font-bold"><ArrowLeft size={16} />Church</button>}
        {a.logoURL && <img key={a.logoURL} src={a.logoURL} alt={a.logoAlt} referrerPolicy="no-referrer" className="h-16 max-w-52 object-contain object-left"
          onError={(event) => { event.currentTarget.style.display = 'none'; }} />}
        {a.eyebrow && <span className="festival-hero-badge px-4 py-3 text-[10px] font-black uppercase tracking-[0.24em]">{a.eyebrow}</span>}
      </div>
      <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.35 }}
        className={`festival-hero-copy ${a.textAlign === 'center' ? 'mx-auto text-center' : ''}`}>
        <div className="festival-hero-copy-backdrop">
          <p className={`mb-4 flex items-center gap-2 text-xs font-bold uppercase tracking-widest ${a.textAlign === 'center' ? 'justify-center' : ''}`}><CalendarDays size={16} />{portal.startsAt.toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' })}</p>
          <h1>{portal.title}</h1>
          <p className="mt-5 whitespace-pre-line text-base font-medium leading-relaxed">{portal.description}</p>
        </div>
        <div className={`mt-7 flex flex-wrap gap-3 ${a.textAlign === 'center' ? 'justify-center' : ''}`}>
          {portal.ticketsEnabled && <a href="#tickets" className="festival-action px-5 py-4 text-xs font-bold">{a.ticketLabel}</a>}
          {portal.foodDrinkEnabled && <a href="#food" className="festival-action-secondary px-5 py-4 text-xs font-bold">{a.foodLabel}</a>}
        </div>
      </motion.div>
    </div>
  </header>;
}
