import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { beforeEach, afterAll, describe, expect, it } from 'vitest';
import { DEFAULT_EVENT_APPEARANCE } from '../../functions/src/shared/eventAppearance';

const projectId = 'kandilo-2f7a9';
const app = initializeApp({ projectId }, 'appearance-tests');
const db = getFirestore(app);
const eventId = 'appearance-festival', churchId = 'appearance-parish';
const ref = db.doc(`eventPortals/${eventId}`);
async function call(name: string, data: Record<string, unknown>, uid = 'appearance-admin'): Promise<any> {
  const response = await fetch(`http://127.0.0.1:5008/${projectId}/us-central1/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data: { ...data, __testAuth: { uid, email: `${uid}@example.com` } } }) });
  const body = await response.json() as any;
  if (body.error) throw Object.assign(new Error(body.error.message), { code: body.error.status });
  return body.result;
}
const save = (changes: Record<string, unknown> = {}, uid?: string) => call('saveEventAppearance', {
  eventId, expectedRevision: 0, heroImageURL: 'https://example.com/banner.jpg', appearance: DEFAULT_EVENT_APPEARANCE, ...changes,
}, uid);
beforeEach(async () => {
  await fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8088'}/emulator/v1/projects/${projectId}/databases/(default)/documents`, { method: 'DELETE' });
  await db.doc(`churches/${churchId}`).set({ isActive: true, country: 'CA' });
  await db.doc(`churches/${churchId}/members/appearance-admin`).set({ status: 'active', role: 'admin' });
  await db.doc(`churches/${churchId}/members/appearance-member`).set({ status: 'active', role: 'member' });
  await ref.set({ churchId, slug: eventId, status: 'published', title: 'Festival', heroImageURL: '', ticketsEnabled: true,
    startsAt: Timestamp.now(), endsAt: Timestamp.fromMillis(Date.now() + 86400000), setupChecklist: { payments: true } });
});
afterAll(() => deleteApp(app));
describe('festival appearance operations', () => {
  it('checks the current parish, parent and role for artwork and post attachments', async () => {
    const content = Buffer.from('RIFFxxxxWEBP', 'ascii').toString('base64');
    const artwork = { churchId, parentId: eventId, kind: 'eventGraphic', contentType: 'image/webp', content };
    await ref.update({ status: 'draft' });
    await expect(call('uploadParishAsset', artwork, 'appearance-member')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(call('uploadParishAsset', { ...artwork, contentType: 'image/svg+xml' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const first = await call('uploadParishAsset', artwork);
    const second = await call('uploadParishAsset', artwork);
    expect(first.fileName).not.toBe(second.fileName);
    expect(new URL(first.url).hostname).toMatch(/^(127\.0\.0\.1|localhost)$/);
    expect(first.url).toContain(encodeURIComponent('event-graphics/' + eventId + '/'));
    const image = await fetch(first.url);
    expect(image.status).toBe(200);
    expect(Buffer.from(await image.arrayBuffer()).toString('base64')).toBe(content);
    expect(await call('readParishAsset', { ...artwork, fileName: first.fileName })).toMatchObject({ content });
    await ref.update({ status: 'archived' });
    await expect(call('uploadParishAsset', artwork)).rejects.toMatchObject({ code: 'FAILED_PRECONDITION' });
    const post = { churchId, parentId: 'weekly', kind: 'postAttachment', fileName: 'bulletin.pdf',
      contentType: 'application/pdf', content: Buffer.from('%PDF-1.7 parish bulletin').toString('base64') };
    await expect(call('uploadParishAsset', post)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const parent = db.doc(`churches/${churchId}/posts/weekly`);
    await parent.set({ status: 'draft' });
    await call('uploadParishAsset', post);
    await expect(call('readParishAsset', post, 'appearance-member')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(call('readParishAsset', post)).resolves.toMatchObject({ content: post.content });
    await parent.update({ status: 'published' });
    await expect(call('readParishAsset', post, 'appearance-member')).resolves.toMatchObject({ content: post.content });
    await expect(call('readParishAsset', post, 'outsider')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await db.doc(`churches/${churchId}`).update({ isActive: false });
    await expect(call('readParishAsset', post, 'appearance-member')).rejects.toMatchObject({ code: 'FAILED_PRECONDITION' });
  });

  it('saves only presentation fields and projects the safe design publicly', async () => {
    expect(await save()).toEqual({ success: true, revision: 1 });
    expect((await ref.get()).data()).toMatchObject({ status: 'published', ticketsEnabled: true, setupChecklist: { payments: true }, appearanceRevision: 1 });
    await ref.update({ 'appearance.staffNotes': 'never public' });
    const content = await call('getPublicEventContent', { eventId });
    expect(content.portal.appearance).toEqual(DEFAULT_EVENT_APPEARANCE);
    expect(content.portal).not.toHaveProperty('appearanceRevision');
  });
  it('rejects wrong roles, inactive membership/parishes, archived events and unsafe input', async () => {
    await expect(save({}, 'appearance-member')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(save({}, 'outsider')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(save({ appearance: { accentColor: 'url(javascript:1)' } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(save({ heroImageURL: 'data:image/svg+xml,bad' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await db.doc(`churches/${churchId}/members/appearance-admin`).update({ status: 'suspended' });
    await expect(save()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await db.doc(`churches/${churchId}/members/appearance-admin`).update({ status: 'active' });
    await db.doc(`churches/${churchId}`).update({ isActive: false });
    await expect(save()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await db.doc(`churches/${churchId}`).update({ isActive: true });
    await ref.update({ status: 'archived' });
    await expect(save()).rejects.toMatchObject({ code: 'FAILED_PRECONDITION' });
  });
  it('prevents simultaneous administrators from overwriting each other', async () => {
    const results = await Promise.allSettled([save(), save({ appearance: { ...DEFAULT_EVENT_APPEARANCE, accentColor: '#123456' } })]);
    expect(results.filter((value) => value.status === 'fulfilled')).toHaveLength(1);
    expect((results.find((value) => value.status === 'rejected') as PromiseRejectedResult).reason.code).toBe('ABORTED');
    expect(await save({ expectedRevision: 1 })).toMatchObject({ revision: 2 });
  });
  it('preserves saved appearance and graphics when an administrator saves event basics', async () => {
    await save();
    await call('saveEventPortalSetup', { eventId, churchId, slug: eventId, title: 'Renamed festival', description: 'A parish festival',
      venueName: 'Hall', venueAddress: '123 Main Street', startsAt: new Date().toISOString(), endsAt: new Date(Date.now() + 86400000).toISOString(),
      status: 'draft', focusEnabled: false, focusStartsAt: null, focusEndsAt: null, ticketsEnabled: true, gateScanningEnabled: true,
      reEntryEnabled: false, foodDrinkEnabled: false, foodOrderingEnabled: false, campaignsEnabled: false,
      setupChecklist: { basics: true, tickets: false, schedule: false, foodDrink: false, campaigns: false, staff: false, payments: false } });
    expect((await ref.get()).data()).toMatchObject({ title: 'Renamed festival', heroImageURL: 'https://example.com/banner.jpg', appearance: DEFAULT_EVENT_APPEARANCE, appearanceRevision: 1 });
  });
});
