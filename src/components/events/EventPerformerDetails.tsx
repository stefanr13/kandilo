import type { EventPerformer } from '../../lib/eventPlatform/model';

function publicHttpsUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url : null;
  } catch { return null; }
}

export default function EventPerformerDetails({ performers, performerIds }: { performers: EventPerformer[]; performerIds: string[] }) {
  const selected = performers.filter((performer) => performer.published && performerIds.includes(performer.id));
  if (!selected.length) return null;
  return <div className="mt-5 space-y-4 border-t border-gray-200 pt-5">
    {selected.map((performer) => {
      const photo = publicHttpsUrl(performer.imageURL);
      const links = [...new Set(performer.links)].map(publicHttpsUrl).filter((link): link is URL => link !== null);
      return <article key={performer.id} className="space-y-2">
        <div className="flex items-center gap-3">
          {photo && <img src={photo.href} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-14 w-14 rounded-xl object-cover"
            onError={(event) => { event.currentTarget.style.display = 'none'; }} />}
          <div><h4 className="text-sm font-black event-ink">{performer.name}</h4>
            {performer.subtitle && <p className="text-xs font-bold event-muted">{performer.subtitle}</p>}</div>
        </div>
        {performer.description && <p className="whitespace-pre-line text-sm leading-relaxed event-muted">{performer.description}</p>}
        {links.length > 0 && <ul className="flex flex-wrap gap-3">{links.map((link) => <li key={link.href}>
          <a href={link.href} target="_blank" rel="noopener noreferrer" className="text-xs font-bold event-accent underline">{link.hostname}</a>
        </li>)}</ul>}
      </article>;
    })}
  </div>;
}
