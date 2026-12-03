import type { User } from 'firebase/auth';
import EventTickets from './EventTickets';
import EventCampaignDonation from './EventCampaignDonation';
import EventPerformerDetails from './EventPerformerDetails';
import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import EventHero from './EventHero';
import { eventAppearanceStyle, normalizeEventAppearance, type EventSection } from '../../lib/eventPlatform/appearance';
import './appearance.css';
import {
  Clock,
  Heart,
  Info,
  MapPin,
  Utensils,
} from 'lucide-react';
import { useEventPortal, type EventPortalData } from '../../hooks/useEventPortal';
import { getEventFoodOrder, submitEventFoodOrder, type CustomerFoodOrder } from '../../lib/api/eventPlatform';
import { completeFoodOrderRequest, foodOrderRequest, lastFoodOrderRequest, restoreFoodOrderRequest } from '../../lib/eventPlatform/foodOrderSession';
import type {
  EventMenuItem,
  EventPerformer,
  EventScheduleItem,
  EventAnnouncement,
} from '../../lib/eventPlatform/model';

interface EventPortalScreenProps {
  slug: string;
  currentUser?: User | null;
  authPending?: boolean;
  onBackToChurch?: () => void;
  showBackToChurch?: boolean;
}

const currencyFormatter = new Intl.NumberFormat('en-CA', {
  style: 'currency',
  currency: 'CAD',
});

function formatCents(cents: number, currency = 'CAD'): string {
  if (currency === 'CAD') {
    return currencyFormatter.format(cents / 100);
  }
  return new Intl.NumberFormat('en-CA', { style: 'currency', currency }).format(cents / 100);
}

function scheduleState(item: EventScheduleItem, now: Date): 'past' | 'now' | 'next' {
  if (item.startTime <= now && item.endTime >= now) {
    return 'now';
  }
  return item.endTime < now ? 'past' : 'next';
}

function performerNames(item: EventScheduleItem, performers: EventPerformer[]): string {
  const names = item.performerIds
    .map((id) => performers.find((performer) => performer.id === id)?.name)
    .filter(Boolean);
  return names.length > 0 ? names.join(', ') : item.stage || item.location || 'Festival program';
}

function ScheduleRow({
  item,
  performers,
  selected,
  onSelect,
}: {
  item: EventScheduleItem;
  performers: EventPerformer[];
  selected: boolean;
  onSelect: () => void;
}) {
  const state = scheduleState(item, new Date());
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`w-full grid grid-cols-[72px_1fr] gap-4 border-b border-gray-100 py-4 text-left last:border-b-0 ${
        state === 'past' ? 'opacity-45' : ''
      }`}
    >
      <div>
        <p className="text-xs font-black event-ink">
          {item.startTime.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
        </p>
        <p className="mt-1 text-[9px] font-black uppercase tracking-widest event-accent">
          {state === 'now' ? 'Now' : state === 'past' ? 'Done' : 'Next'}
        </p>
      </div>
      <div className={`min-w-0 border-l-2 pl-4 ${selected ? 'event-selected' : 'border-gray-100'}`}>
        <p className="truncate text-sm font-black event-ink">{item.title}</p>
        <p className="mt-1 truncate text-xs font-bold event-muted">{performerNames(item, performers)}</p>
      </div>
    </button>
  );
}

function MenuSection({
  items,
  orderingEnabled,
  quantities,
  onChangeQuantity,
}: {
  items: EventMenuItem[];
  orderingEnabled: boolean;
  quantities: Record<string, number>;
  onChangeQuantity: (item: EventMenuItem, quantity: number) => void;
}) {
  const grouped = useMemo(() => {
    const groups = new Map<string, EventMenuItem[]>();
    items.forEach((item) => {
      groups.set(item.category, [...(groups.get(item.category) ?? []), item]);
    });
    return Array.from(groups.entries());
  }, [items]);

  return (
    <div className="space-y-6">
      {grouped.map(([category, categoryItems]) => (
        <section key={category}>
          <h3 className="text-[10px] font-black uppercase tracking-[0.24em] event-accent">{category}</h3>
          <div className="mt-3 divide-y divide-gray-100">
            {categoryItems.map((item) => {
              const quantityRemaining = item.inventoryMode === 'tracked' ? item.quantityAvailable ?? 0 : null;
              const soldOut = item.soldOut || quantityRemaining === 0;
              const maxSelectable = Math.min(item.maxPerOrder, quantityRemaining ?? item.maxPerOrder);
              return (
                <div key={item.id} className="grid grid-cols-[1fr_auto] gap-4 py-4">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="truncate text-sm font-black event-ink">{item.name}</p>
                      {soldOut && (
                        <span className="rounded-full bg-red-50 px-2 py-1 text-[9px] font-black uppercase tracking-widest text-red-700">
                          Sold out
                        </span>
                      )}
                      {quantityRemaining !== null && quantityRemaining > 0 && quantityRemaining <= 10 && (
                        <span className="rounded-full bg-amber-50 px-2 py-1 text-[9px] font-black uppercase tracking-widest text-amber-700">
                          {quantityRemaining} left
                        </span>
                      )}
                    </div>
                    <p className="mt-1 line-clamp-2 text-xs font-medium event-muted">{item.description}</p>
                  </div>
                  <div className="flex flex-col items-end gap-2">
                    <span className="flex h-10 items-center rounded-xl bg-gray-950 px-4 text-[10px] font-black uppercase tracking-widest text-white">
                      {formatCents(item.priceCents, item.currency)}
                    </span>
                    {orderingEnabled && !soldOut && (
                      <div className="flex h-9 items-center overflow-hidden rounded-xl event-soft">
                        <button
                          type="button"
                          onClick={() => onChangeQuantity(item, Math.max(0, (quantities[item.id] ?? 0) - 1))}
                          className="h-9 w-9 text-sm font-black event-muted disabled:text-gray-300"
                          disabled={(quantities[item.id] ?? 0) === 0}
                          aria-label={`Remove one ${item.name}`}
                        >
                          -
                        </button>
                        <span className="w-8 text-center text-xs font-black event-ink">{quantities[item.id] ?? 0}</span>
                        <button
                          type="button"
                          onClick={() => onChangeQuantity(item, Math.min(maxSelectable, (quantities[item.id] ?? 0) + 1))}
                          className="h-9 w-9 text-sm font-black event-ink disabled:text-gray-300"
                          disabled={(quantities[item.id] ?? 0) >= maxSelectable}
                          aria-label={`Add one ${item.name}`}
                        >
                          +
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}

function AnnouncementStrip({ announcements }: { announcements: EventAnnouncement[] }) {
  if (announcements.length === 0) {
    return null;
  }
  const latest = announcements[0];
  const style = latest.priority === 'urgent'
    ? 'bg-[#800000] text-white'
    : latest.priority === 'offer'
      ? 'bg-[#937022] text-white'
      : 'bg-gray-950 text-white';
  return (
    <section className={`${style} px-5 py-4 lg:px-8`}>
      <div className="mx-auto flex max-w-7xl flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p className="text-[10px] font-black uppercase tracking-[0.24em] opacity-70">
            {latest.priority === 'urgent' ? 'Urgent announcement' : latest.priority === 'offer' ? 'Event offer' : 'Event update'}
          </p>
          <h2 className="mt-1 break-words text-lg font-black tracking-tight">{latest.title}</h2>
          <p className="mt-1 break-words text-sm font-semibold opacity-75">{latest.body}</p>
        </div>
        {announcements.length > 1 && (
          <span className="text-[10px] font-black uppercase tracking-widest opacity-60">
            {announcements.length} updates
          </span>
        )}
      </div>
    </section>
  );
}

export default function EventPortalScreen(props: EventPortalScreenProps) {
  const userId = props.currentUser?.uid ?? null;
  const data = useEventPortal(props.slug, userId);
  return <EventPortalView key={JSON.stringify([props.slug, userId, Boolean(data.portal)])} {...props} data={data} />;
}

export function EventPortalView({ slug, onBackToChurch, showBackToChurch = false, currentUser, authPending = false, data, preview = false }:
  EventPortalScreenProps & { data: EventPortalData; preview?: boolean }) {
  const { portal, ticketTiers, scheduleItems, performers, menuItems, campaigns, announcements, loading, error } = data;
  const [selectedCampaignId, setSelectedCampaignId] = useState<string | null>(null);
  const [selectedScheduleId, setSelectedScheduleId] = useState<string | null>(null);
  const [menuQuantities, setMenuQuantities] = useState<Record<string, number>>({});
  const [orderForm, setOrderForm] = useState({
    customerName: '',
    customerEmail: '',
    customerPhone: '',
    specialInstructions: '',
  });
  const [orderSubmitting, setOrderSubmitting] = useState(false);
  const [orderMessage, setOrderMessage] = useState('');
  const [lastOrderCode, setLastOrderCode] = useState('');
  const receiptScope = JSON.stringify([slug, currentUser?.uid ?? null]);
  const hasPortal = Boolean(portal);
  const [receiptRequestId, setReceiptRequestId] = useState('');
  const [customerOrder, setCustomerOrder] = useState<CustomerFoodOrder | null>(null);
  const confirmOrder = useCallback((requestId: string, order: CustomerFoodOrder) => {
    setCustomerOrder(order);
    const previous = lastFoodOrderRequest(receiptScope);
    if (previous?.requestId === requestId && !previous.complete) {
      completeFoodOrderRequest(receiptScope, requestId);
      setMenuQuantities({});
      setOrderForm({ customerName: '', customerEmail: '', customerPhone: '', specialInstructions: '' });
      setLastOrderCode(order.orderCode);
      setOrderMessage(`Order ${order.orderCode} was received. Check its status below.`);
    }
  }, [receiptScope]);
  useEffect(() => {
    setReceiptRequestId(preview || authPending || !hasPortal ? '' : restoreFoodOrderRequest(slug, receiptScope)?.requestId ?? '');
    setCustomerOrder(null);
    setMenuQuantities({});
    setOrderMessage('');
    setLastOrderCode('');
  }, [slug, receiptScope, hasPortal, preview, authPending]);
  useEffect(() => {
    if (preview || !hasPortal || !receiptRequestId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async () => {
      try {
        const { order } = await getEventFoodOrder(slug, receiptRequestId);
        if (!stopped && order) confirmOrder(receiptRequestId, order);
      } catch (error) { console.warn('Order status is temporarily unavailable:', error); }
      finally { if (!stopped) timer = setTimeout(refresh, 15_000); }
    };
    void refresh();
    return () => { stopped = true; clearTimeout(timer); };
  }, [slug, hasPortal, receiptRequestId, confirmOrder, preview]);
  const selectedScheduleItem =
    scheduleItems.find((item) => item.id === selectedScheduleId)
    ?? scheduleItems.find((item) => scheduleState(item, new Date()) === 'now')
    ?? scheduleItems[0]
    ?? null;
  const cartItems = useMemo(() => menuItems
    .map((item) => {
      const quantityRemaining = item.inventoryMode === 'tracked' ? item.quantityAvailable ?? 0 : null;
      const maxSelectable = Math.min(item.maxPerOrder, quantityRemaining ?? item.maxPerOrder);
      return {
        item,
        quantity: Math.min(menuQuantities[item.id] ?? 0, maxSelectable),
        soldOut: item.soldOut || quantityRemaining === 0,
      };
    })
    .filter((entry) => entry.quantity > 0 && !entry.soldOut), [menuItems, menuQuantities]);
  const cartTotalCents = cartItems.reduce((sum, entry) => sum + entry.item.priceCents * entry.quantity, 0);
  const cartCurrency = cartItems[0]?.item.currency ?? 'CAD';

  const changeMenuQuantity = (item: EventMenuItem, quantity: number) => {
    setOrderMessage('');
    setLastOrderCode('');
    setMenuQuantities((current) => {
      const next = { ...current };
      const quantityRemaining = item.inventoryMode === 'tracked' ? item.quantityAvailable ?? 0 : null;
      const maxSelectable = Math.min(item.maxPerOrder, quantityRemaining ?? item.maxPerOrder);
      const safeQuantity = item.soldOut || quantityRemaining === 0 ? 0 : Math.max(0, Math.min(maxSelectable, quantity));
      if (safeQuantity === 0) {
        delete next[item.id];
      } else {
        next[item.id] = safeQuantity;
      }
      return next;
    });
  };

  const submitFoodOrder = async () => {
    if (preview || authPending || !portal || !portal.foodOrderingEnabled || orderSubmitting || cartItems.length === 0) {
      return;
    }
    if (!orderForm.customerName.trim() || (!orderForm.customerEmail.trim() && !orderForm.customerPhone.trim())) {
      setOrderMessage('Enter your name and an email or phone number so staff can contact you about pickup.');
      return;
    }

    setOrderSubmitting(true);
    setOrderMessage('');
    setLastOrderCode('');
    let requestId = '';
    try {
      const input = {
        eventId: portal.id,
        customerName: orderForm.customerName.trim(),
        customerEmail: orderForm.customerEmail.trim(),
        customerPhone: orderForm.customerPhone.trim(),
        specialInstructions: orderForm.specialInstructions.trim(),
        items: cartItems.map((entry) => ({
          menuItemId: entry.item.id,
          quantity: entry.quantity,
        })).sort((a, b) => a.menuItemId.localeCompare(b.menuItemId)),
      };
      requestId = foodOrderRequest(receiptScope);
      setReceiptRequestId(requestId);
      const result = await submitEventFoodOrder({ ...input, requestId });
      confirmOrder(requestId, result);
      setLastOrderCode(result.orderCode);
      setOrderMessage(
        result.paymentStatus === 'pay_at_pickup' && result.status !== 'cancelled'
          ? `Order ${result.orderCode} was sent. Pay ${formatCents(result.totalCents, result.currency)} at pickup.`
          : `Order ${result.orderCode} was sent.`
      );
    } catch (submitError) {
      console.error('Failed to submit event food order:', submitError);
      if (requestId) {
        const recovered = await getEventFoodOrder(portal.id, requestId).catch(() => null);
        if (recovered?.order) {
          confirmOrder(requestId, recovered.order);
          return;
        }
      }
      setOrderMessage(submitError instanceof Error && submitError.message
        ? submitError.message
        : 'Unable to submit this order right now. Please try again at the event counter.');
    } finally {
      setOrderSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-950 text-white">
        <p className="text-xs font-black uppercase tracking-[0.3em] text-white/50">Loading event</p>
      </div>
    );
  }

  if (!portal) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-50 p-8 text-center">
        <div>
          <Info className="mx-auto text-gray-300" size={40} />
          <h1 className="mt-4 text-2xl font-black tracking-tight text-gray-950">Event unavailable</h1>
          <p className="mt-2 max-w-sm text-sm font-medium text-gray-500">{error || 'This event is not published.'}</p>
        </div>
      </div>
    );
  }

  const appearance = normalizeEventAppearance(portal.appearance);
  const sections: Record<EventSection, ReactNode> = {
    tickets: portal.ticketsEnabled && <EventTickets key={`${portal.id}:${currentUser?.uid ?? 'guest'}`} portal={portal} tiers={ticketTiers} user={currentUser} preview={preview} />,
    schedule: appearance.showSchedule && (<section id="schedule" className="festival-panel p-6 lg:p-8">
            <div className="mb-5 flex items-center gap-3">
              <Clock className="event-accent" size={24} />
              <div>
                <p className="text-[10px] font-black uppercase tracking-[0.24em] event-accent">Program</p>
                <h2 className="text-2xl font-black tracking-tight">Schedule</h2>
              </div>
            </div>
            {scheduleItems.length > 0 ? (
              <div className="festival-schedule-grid grid gap-6">
                <div>
                  {scheduleItems.map((item) => (
                    <ScheduleRow
                      key={item.id}
                      item={item}
                      performers={performers}
                      selected={selectedScheduleItem?.id === item.id}
                      onSelect={() => setSelectedScheduleId(item.id)}
                    />
                  ))}
                </div>
                {selectedScheduleItem && (
                  <div className="rounded-2xl event-soft p-5">
                    {selectedScheduleItem.imageURL && (
                      <img
                        src={selectedScheduleItem.imageURL}
                        alt=""
                        className="mb-5 aspect-[16/9] w-full rounded-2xl object-cover"
                        onError={(event) => {
                          event.currentTarget.style.display = 'none';
                        }}
                      />
                    )}
                    <h3 className="text-xl font-black tracking-tight">{selectedScheduleItem.title}</h3>
                    <p className="mt-2 text-sm font-bold event-accent">{performerNames(selectedScheduleItem, performers)}</p>
                    <p className="mt-4 text-sm font-medium leading-relaxed event-muted">{selectedScheduleItem.description}</p>
                    <EventPerformerDetails performers={performers} performerIds={selectedScheduleItem.performerIds} />
                    <p className="mt-4 flex items-center gap-2 text-xs font-black uppercase tracking-widest event-muted">
                      <MapPin size={14} />
                      {selectedScheduleItem.stage || selectedScheduleItem.location || portal.venueName}
                    </p>
                  </div>
                )}
              </div>
            ) : (
              <p className="py-8 text-sm font-bold event-muted">The public schedule has not been published yet.</p>
            )}
          </section>),
    foodDrink: portal.foodDrinkEnabled && (
            <section id="food" className="festival-panel p-6 lg:p-8">
              <div className="mb-5 flex items-center gap-3">
                <Utensils className="event-accent" size={24} />
                <div>
                  <p className="text-[10px] font-black uppercase tracking-[0.24em] event-accent">
                    {portal.foodOrderingEnabled ? 'Order ahead' : 'Menu'}
                  </p>
                  <h2 className="text-2xl font-black tracking-tight">Food & drink</h2>
                </div>
              </div>
              {menuItems.length > 0 ? (
                <MenuSection
                  items={menuItems}
                  orderingEnabled={portal.foodOrderingEnabled}
                  quantities={menuQuantities}
                  onChangeQuantity={changeMenuQuantity}
                />
              ) : (
                <p className="py-8 text-sm font-bold event-muted">Food and drink information will appear when the menu is published.</p>
              )}
              {portal.foodOrderingEnabled ? (
                <div className="mt-6 rounded-2xl event-soft p-5">
                  <div className="flex items-center justify-between gap-4">
                    <p className="text-sm font-black event-ink">Pickup order</p>
                    <p className="text-sm font-black event-ink">{formatCents(cartTotalCents, cartCurrency)}</p>
                  </div>
                  {customerOrder && (
                    <div className="mt-4 rounded-xl border border-green-200 bg-green-50 p-4 text-sm text-green-900" role="status">
                      <p className="font-bold">Order {customerOrder.orderCode}: {customerOrder.status.replaceAll('_', ' ')}</p>
                      <p>{formatCents(customerOrder.totalCents, customerOrder.currency)} · {customerOrder.paymentStatus.replaceAll('_', ' ')}</p>
                      <p className="mt-1 text-xs">Keep this page or save your order code for pickup.</p>
                    </div>
                  )}
                  {cartItems.length > 0 ? (
                    <div className="mt-4 space-y-2">
                      {cartItems.map(({ item, quantity }) => (
                        <div key={item.id} className="flex items-center justify-between gap-3 text-xs font-bold event-muted">
                          <span>{quantity}x {item.name}</span>
                          <span>{formatCents(item.priceCents * quantity, item.currency)}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="mt-4 text-xs font-bold event-muted">Add menu items to start an order.</p>
                  )}
                  <div className="mt-5 grid gap-3">
                    <input aria-label="Name for pickup" maxLength={120} value={orderForm.customerName} onChange={(event) => setOrderForm({ ...orderForm, customerName: event.target.value })} placeholder="Name for pickup" className="rounded-xl border-none bg-white px-4 py-3 text-xs font-bold" />
                    <input aria-label="Email" maxLength={254} value={orderForm.customerEmail} onChange={(event) => setOrderForm({ ...orderForm, customerEmail: event.target.value })} placeholder="Email" inputMode="email" className="rounded-xl border-none bg-white px-4 py-3 text-xs font-bold" />
                    <input aria-label="Phone" maxLength={40} value={orderForm.customerPhone} onChange={(event) => setOrderForm({ ...orderForm, customerPhone: event.target.value })} placeholder="Phone" inputMode="tel" className="rounded-xl border-none bg-white px-4 py-3 text-xs font-bold" />
                    <textarea aria-label="Pickup notes" maxLength={500} value={orderForm.specialInstructions} onChange={(event) => setOrderForm({ ...orderForm, specialInstructions: event.target.value })} placeholder="Pickup notes" rows={3} className="rounded-xl border-none bg-white px-4 py-3 text-xs font-bold" />
                  </div>
                  <button
                    type="button"
                    onClick={() => void submitFoodOrder()}
                    disabled={preview || authPending || orderSubmitting || cartItems.length === 0}
                    className="mt-4 flex h-12 w-full items-center justify-center rounded-xl event-primary-button px-4 text-[10px] font-black uppercase tracking-widest text-white disabled:bg-gray-200"
                  >
                    {orderSubmitting ? 'Sending order' : 'Submit pickup order'}
                  </button>
                  {orderMessage && (
                    <p className={`mt-3 text-xs font-black ${lastOrderCode ? 'text-green-700' : 'event-accent'}`}>
                      {orderMessage}
                    </p>
                  )}
                  <p className="mt-3 text-[11px] font-bold leading-relaxed event-muted">
                    Payment is collected at pickup. Online card checkout is not connected for this event yet.
                  </p>
                </div>
              ) : (
                <p className="mt-6 rounded-2xl event-soft px-5 py-4 text-xs font-bold event-muted">
                  Online ordering is not available yet.
                </p>
              )}
            </section>
          ),
    campaigns: portal.campaignsEnabled && (
            <section id="campaigns" className="festival-panel p-6 lg:p-8">
              <div className="mb-5 flex items-center gap-3">
                <Heart className="event-accent" size={24} />
                <div>
                  <p className="text-[10px] font-black uppercase tracking-[0.24em] event-accent">Support</p>
                  <h2 className="text-2xl font-black tracking-tight">Event campaigns</h2>
                </div>
              </div>
              {campaigns.length > 0 ? campaigns.map((campaign) => (
                <div key={campaign.id} className="border-b border-gray-100 py-4 last:border-b-0">
                  <p className="text-sm font-black event-ink">{campaign.title}</p>
                  <p className="mt-1 text-xs font-medium event-muted">{campaign.description}</p>
                  <span className="mt-3 inline-flex rounded-xl bg-gray-950 px-4 py-3 text-[10px] font-black uppercase tracking-widest text-white">
                    {formatCents(campaign.suggestedAmountCents, campaign.currency)}
                  </span>
                  <button type="button" disabled={preview} onClick={() => setSelectedCampaignId(campaign.id)} className="ml-3 rounded-xl event-primary-button px-4 py-3 text-xs font-bold text-white">Donate</button>
                  {selectedCampaignId === campaign.id && <EventCampaignDonation key={`${portal.id}:${campaign.id}:${currentUser?.uid ?? 'guest'}`} portal={portal} campaign={campaign} user={currentUser} onClose={() => setSelectedCampaignId(null)} />}
                </div>
              )) : (
                <p className="py-8 text-sm font-bold event-muted">Donation campaigns will appear here when published.</p>
              )}
            </section>
          ),
    info: appearance.showVenue && (<section className="festival-panel p-6 lg:p-8">
            <p className="text-[10px] font-black uppercase tracking-[0.24em] event-accent">Venue</p>
            <h2 className="mt-2 text-2xl font-black tracking-tight">{portal.venueName || 'Event venue'}</h2>
            <p className="mt-3 text-sm font-medium leading-relaxed event-muted">{portal.venueAddress}</p>
          </section>),
  };
  return <div className="festival-page min-h-screen" data-corners={appearance.cornerStyle} style={eventAppearanceStyle(appearance)}>
    <EventHero portal={portal} onBackToChurch={onBackToChurch} showBackToChurch={showBackToChurch} />
    {error && data.lastUpdatedAt && <p role="status" className="mx-auto max-w-5xl px-6 py-3 text-sm">
      {error} Showing details last updated {new Date(data.lastUpdatedAt).toLocaleString()}.
    </p>}
    <AnnouncementStrip announcements={announcements} />
    <main className={`festival-main festival-main--${appearance.layout}`}>
      {appearance.sectionOrder.map((section) => <Fragment key={section}>{sections[section]}</Fragment>)}
    </main>
  </div>;
}
