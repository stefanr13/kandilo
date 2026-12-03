import { randomUUID } from 'node:crypto';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const app = initializeApp({ projectId: 'kandilo-2f7a9' }, 'event-program-tests');
const db = getFirestore(app);
let eventId: string;
let churchId: string;
let uid: string;
const begins = '2026-12-01T17:00:00.000Z';
const ends = '2026-12-01T23:00:00.000Z';
beforeAll(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Event program tests require the Firebase emulators.');
});
beforeEach(async () => {
  const suffix = randomUUID();
  eventId = `program-${suffix}`; churchId = `church-${suffix}`; uid = `admin-${suffix}`;
  await db.doc(`churches/${churchId}`).set({ isActive: true });
  await db.doc(`churches/${churchId}/members/${uid}`).set({ role: 'admin', status: 'active' });
  await db.doc(`eventPortals/${eventId}`).set({ churchId, slug: eventId, status: 'published', startsAt: Timestamp.fromDate(new Date(begins)), endsAt: Timestamp.fromDate(new Date(ends)) });
});
afterAll(() => deleteApp(app));

async function call(name: string, data: Record<string, unknown>, auth: Record<string, unknown> | null = { uid, email: 'staff@example.com', emailVerified: true }) {
  const response = await fetch(`http://127.0.0.1:5008/kandilo-2f7a9/us-central1/${name}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data: { ...data, ...(auth ? { __testAuth: auth } : {}) } }),
  });
  const body = await response.json() as { result?: { itemId: string }; error?: { status: string; message: string } };
  if (body.error) throw body.error;
  if (!body.result) throw new Error('Missing callable result');
  return body.result;
}
function performer(overrides: Record<string, unknown> = {}) {
  return { eventId, name: 'Festival Choir', subtitle: 'Parish choir', description: 'Evening hymns', imageURL: '', links: ['https://example.com/choir'], published: true, ...overrides };
}
function slot(overrides: Record<string, unknown> = {}) {
  return { eventId, title: 'Choir performance', description: '', startTime: '2026-12-01T18:00:00.000Z', endTime: '2026-12-01T19:00:00.000Z', stage: 'Main', location: 'Hall', performerIds: [], imageURL: '', published: true, ...overrides };
}

describe('event program administration', () => {
  it('creates and updates a performer and schedule with server-owned attribution', async () => {
    const row = await call('upsertEventPerformer', performer({ updatedBy: 'attacker' }));
    const schedule = await call('upsertEventScheduleItem', slot({ performerIds: [row.itemId] }));
    const saved = await db.doc(`eventPerformers/${row.itemId}`).get();
    expect(saved.get('updatedBy')).toBe(uid);
    expect(saved.get('eventId')).toBe(eventId);
    await call('upsertEventScheduleItem', slot({ itemId: schedule.itemId, title: 'Updated performance', performerIds: [row.itemId] }));
    expect((await db.doc(`eventScheduleItems/${schedule.itemId}`).get()).get('title')).toBe('Updated performance');
  });

  it('rejects unsigned, unverified, and ordinary-member mutations', async () => {
    await expect(call('upsertEventPerformer', performer(), null)).rejects.toMatchObject({ status: 'UNAUTHENTICATED' });
    await expect(call('upsertEventPerformer', performer(), { uid, emailVerified: false })).rejects.toMatchObject({ status: 'FAILED_PRECONDITION' });
    await db.doc(`churches/${churchId}/members/${uid}`).update({ role: 'member' });
    await expect(call('upsertEventPerformer', performer())).rejects.toMatchObject({ status: 'PERMISSION_DENIED' });
  });

  it('rejects edits after parish deactivation or membership suspension', async () => {
    await db.doc(`churches/${churchId}`).update({ isActive: false });
    await expect(call('upsertEventPerformer', performer())).rejects.toMatchObject({ status: 'PERMISSION_DENIED' });
    await db.doc(`churches/${churchId}`).update({ isActive: true });
    await db.doc(`churches/${churchId}/members/${uid}`).update({ status: 'suspended' });
    await expect(call('upsertEventScheduleItem', slot())).rejects.toMatchObject({ status: 'PERMISSION_DENIED' });
  });

  it('rejects script URLs and URLs with embedded credentials', async () => {
    await expect(call('upsertEventPerformer', performer({ links: ['javascript:alert(1)'] }))).rejects.toMatchObject({ status: 'INVALID_ARGUMENT' });
    await expect(call('upsertEventPerformer', performer({ imageURL: 'https://user:password@example.com/image.jpg' }))).rejects.toMatchObject({ status: 'INVALID_ARGUMENT' });
  });

  it('rejects missing timezones, reversed slots and times outside the event', async () => {
    for (const patch of [{ startTime: '2026-12-01T18:00' }, { endTime: '2026-12-01T17:30:00.000Z' }, { startTime: '2026-12-01T16:00:00.000Z' }]) {
      await expect(call('upsertEventScheduleItem', slot(patch))).rejects.toMatchObject({ status: 'INVALID_ARGUMENT' });
    }
  });

  it('blocks another event’s item from being edited or referenced', async () => {
    await db.doc('eventPerformers/foreign-program-performer').set({ eventId: 'other-event', published: true });
    await expect(call('upsertEventPerformer', performer({ itemId: 'foreign-program-performer' }))).rejects.toMatchObject({ status: 'NOT_FOUND' });
    await expect(call('upsertEventScheduleItem', slot({ performerIds: ['foreign-program-performer'] }))).rejects.toMatchObject({ status: 'INVALID_ARGUMENT' });
  });

  it('keeps drafts private and requires performers to be published before their slots', async () => {
    const row = await call('upsertEventPerformer', performer({ published: false }));
    await expect(call('upsertEventScheduleItem', slot({ performerIds: [row.itemId] }))).rejects.toMatchObject({ status: 'FAILED_PRECONDITION' });
    await call('upsertEventScheduleItem', slot({ performerIds: [row.itemId], published: false }));
    const response = await fetch('http://127.0.0.1:5008/kandilo-2f7a9/us-central1/getPublicEventContent', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ data: { eventId } }),
    });
    const body = await response.json() as { result: { performers: unknown[]; scheduleItems: unknown[] } };
    expect(body.result.performers).toEqual([]);
    expect(body.result.scheduleItems).toEqual([]);
  });

  it('requires removing schedule references before hiding or deleting a performer', async () => {
    const row = await call('upsertEventPerformer', performer());
    const schedule = await call('upsertEventScheduleItem', slot({ performerIds: [row.itemId] }));
    await expect(call('upsertEventPerformer', performer({ itemId: row.itemId, published: false }))).rejects.toMatchObject({ status: 'FAILED_PRECONDITION' });
    await expect(call('deleteEventPerformer', { eventId, itemId: row.itemId })).rejects.toMatchObject({ status: 'FAILED_PRECONDITION' });
    await call('deleteEventScheduleItem', { eventId, itemId: schedule.itemId });
    await call('deleteEventPerformer', { eventId, itemId: row.itemId });
    expect((await db.doc(`eventPerformers/${row.itemId}`).get()).exists).toBe(false);
  });

  it('serializes concurrent performer removal and schedule creation', async () => {
    const row = await call('upsertEventPerformer', performer());
    const outcomes = await Promise.allSettled([
      call('deleteEventPerformer', { eventId, itemId: row.itemId }),
      call('upsertEventScheduleItem', slot({ performerIds: [row.itemId] })),
    ]);
    expect(outcomes.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const remaining = await db.collection('eventScheduleItems').where('eventId', '==', eventId).get();
    if (remaining.size) expect((await db.doc(`eventPerformers/${row.itemId}`).get()).exists).toBe(true);
  });
});
