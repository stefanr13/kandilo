import { useEffect, useState } from 'react';
import { callFunction } from '../lib/api/client';
import { pollWhileVisible } from '../lib/eventPlatform/visiblePolling';
import {
  mapEventPortal, mapEventTicketTier, mapEventScheduleItem, mapEventPerformer,
  mapEventMenuItem, mapEventCampaign, mapEventAnnouncement,
} from '../lib/db/eventPlatform';
import type {
  EventPortal, EventTicketTier, EventScheduleItem, EventPerformer,
  EventMenuItem, EventCampaign, EventAnnouncement,
} from '../lib/eventPlatform/model';

export interface EventPortalData {
  portal: EventPortal | null;
  ticketTiers: EventTicketTier[];
  scheduleItems: EventScheduleItem[];
  performers: EventPerformer[];
  menuItems: EventMenuItem[];
  campaigns: EventCampaign[];
  announcements: EventAnnouncement[];
  loading: boolean;
  error: string;
  lastUpdatedAt?: number;
}

const EMPTY: EventPortalData = {
  portal: null, ticketTiers: [], scheduleItems: [], performers: [],
  menuItems: [], campaigns: [], announcements: [], loading: true, error: '',
};
type PublicRow = Record<string, unknown> & { id: string };
type PublicContent = { portal: PublicRow | null } & Partial<Record<
  'ticketTiers' | 'scheduleItems' | 'performers' | 'menuItems' | 'campaigns' | 'announcements', PublicRow[]>>;
const snapshot = (data: PublicRow) => ({ id: data.id, data: () => data });

export function useEventPortal(slug: string | null, userId: string | null): EventPortalData {
  const [state, setState] = useState({ slug, userId, data: EMPTY });
  useEffect(() => {
    if (!slug) {
      setState({ slug, userId, data: { ...EMPTY, loading: false, error: 'Event link is not valid.' } });
      return;
    }
    let stopped = false;
    setState({ slug, userId, data: EMPTY });
    const refresh = async () => {
      try {
        const content = await callFunction<{ eventId: string }, PublicContent>('getPublicEventContent', { eventId: slug });
        const data: EventPortalData = {
          portal: content.portal ? mapEventPortal(snapshot(content.portal)) : null,
          ticketTiers: (content.ticketTiers ?? []).map((row) => mapEventTicketTier(snapshot(row))).sort((a, b) => a.priceCents - b.priceCents),
          scheduleItems: (content.scheduleItems ?? []).map((row) => mapEventScheduleItem(snapshot(row))).sort((a, b) => a.startTime.getTime() - b.startTime.getTime()),
          performers: (content.performers ?? []).map((row) => mapEventPerformer(snapshot(row))),
          menuItems: (content.menuItems ?? []).map((row) => mapEventMenuItem(snapshot(row))).sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name)),
          campaigns: (content.campaigns ?? []).map((row) => mapEventCampaign(snapshot(row))),
          announcements: (content.announcements ?? []).map((row) => mapEventAnnouncement(snapshot(row))),
          loading: false, error: '', lastUpdatedAt: Date.now(),
        };
        if (!stopped) setState({ slug, userId, data });
      } catch (error) {
        console.error('Failed to load public event:', error);
        const code = (error as { code?: string } | null)?.code;
        const revoked = ['functions/permission-denied', 'functions/unauthenticated', 'functions/not-found', 'functions/failed-precondition'].includes(code ?? '');
        if (!stopped) setState((current) => ({
          slug, userId, data: { ...(revoked ? EMPTY : current.data), loading: false, error: 'Unable to refresh this event right now.' },
        }));
      }
    };
    const stopPolling = pollWhileVisible(refresh, 30_000);
    return () => { stopped = true; stopPolling(); };
  }, [slug, userId]);
  return state.slug === slug && state.userId === userId ? state.data : EMPTY;
}
