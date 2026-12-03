import { createHash, randomUUID } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { auth, db } from '../../functions/src/shared/firebase';
import { onNewsletterCreated, onNewsletterPublished } from '../../functions/src/modules/churchNotifications';

const { send, notify } = vi.hoisted(() => ({
  send: vi.fn(), notify: vi.fn(),
}));
vi.mock('../../functions/src/shared/clients', () => ({ getResend: () => ({ batch: { send } }) }));
vi.mock('../../functions/src/shared/notify', () => ({ notifyChurchMembers: notify }));
beforeEach(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST) throw new Error('Newsletter tests require local emulators.');
  vi.resetAllMocks();
});

async function publication(count = 1) {
  const id = randomUUID();
  // Invoke the trigger directly so the test controls redelivery after a provider failure.
  const ref = db.collection('newsletterDeliveryTests').doc(id);
  const church = db.collection('churches').doc(id);
  const users = Array.from({ length: count }, (_, i) => ({ uid: `${id}-${i}`, email: `reader${i}.${id}@example.com`, emailVerified: true }));
  const imported = await auth.importUsers(users);
  expect(imported.successCount).toBe(count);
  const batch = db.batch();
  batch.set(church, { name: 'Test parish', isActive: true });
  for (const user of users) batch.set(church.collection('members').doc(user.uid), { status: 'active' });
  await batch.commit();
  await ref.set({ churchId: id, status: 'published', title: 'Weekly bulletin' });
  const event = { data: await ref.get(), params: { newsletterId: id } } as Parameters<typeof onNewsletterCreated.run>[0];
  return { id, ref, event, users, church };
}

it('resumes a failed newsletter batch with the same recipients and key and only publishes one notification', async () => {
  const { id, ref, event } = await publication(51);
  send.mockResolvedValueOnce({ error: null }).mockResolvedValueOnce({ error: { name: 'temporary' } }).mockResolvedValue({ error: null });
  await expect(onNewsletterCreated.run(event)).rejects.toThrow('Newsletter email could not be sent');
  expect((await ref.collection('delivery').get()).docs[0].get('nextOffset')).toBe(50);
  await ref.update({ title: 'Revised after publication' });
  await onNewsletterCreated.run(event);
  await onNewsletterCreated.run(event);
  expect(send.mock.calls.map(([batch]) => batch.length)).toEqual([50, 1, 1]);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[2]);
  expect(send.mock.calls[0][1].idempotencyKey).not.toBe(send.mock.calls[1][1].idempotencyKey);
  expect(notify).toHaveBeenCalledTimes(1);
  expect((await db.collection('notifications').where('newsletterId', '==', id).get()).size).toBe(1);
  expect((await ref.get()).data()).toMatchObject({ emailSent: true, emailRecipientCount: 51 });
  expect((await ref.collection('delivery').get()).empty).toBe(true);
});

it('honors another trigger’s active claim and leaves an ambiguous batch for review beyond the provider retry window', async () => {
  const { id, ref, event } = await publication();
  send.mockImplementationOnce(async () => {
    await ref.update({ status: 'draft' });
    const before = await ref.get();
    await ref.update({ status: 'published' });
    const republished = { data: { before, after: await ref.get() }, params: { newsletterId: id } } as Parameters<typeof onNewsletterPublished.run>[0];
    await expect(onNewsletterPublished.run(republished)).rejects.toMatchObject({ code: 'aborted' });
    throw new Error('provider timeout');
  });
  await expect(onNewsletterCreated.run(event)).rejects.toThrow('provider timeout');
  const pending = (await ref.collection('delivery').get()).docs[0];
  expect(pending.get('nextOffset')).toBe(0);
  await pending.ref.update({ batchStartedAt: new Date(Date.now() - 24 * 60 * 60 * 1000) });
  await onNewsletterCreated.run(event);
  expect(send).toHaveBeenCalledTimes(1);
  expect((await ref.get()).get('emailSendError')).toBe('newsletter_batch_review_required');
  expect((await db.collection('functionRateLimits').doc(`newsletterFanoutByChurch:${id}`).get()).get('count')).toBe(1);
});

async function legacyQueue(ref: FirebaseFirestore.DocumentReference, emails: string[], attempted: boolean) {
  const created = (await ref.get()).createTime!;
  const id = createHash('sha256').update(JSON.stringify([ref.id, created.seconds, created.nanoseconds])).digest('hex');
  const queue = ref.collection('delivery').doc(id);
  await queue.set({ emails, truncated: false, nextOffset: 0,
    email: { subject: 'Weekly bulletin', text: 'Parish news', html: '<p>Parish news</p>' },
    batchStartedAt: attempted ? new Date() : null });
  return queue;
}

it.each(['disabled', 'unverified', 'suspended', 'changed email'] as const)(
  'holds a previously attempted legacy batch when a recipient is %s', async (reason) => {
    const { ref, event, users, church } = await publication(2);
    const queue = await legacyQueue(ref, users.map((user) => user.email), true);
    const user = users[1];
    if (reason === 'disabled') await auth.updateUser(user.uid, { disabled: true });
    if (reason === 'unverified') await auth.updateUser(user.uid, { emailVerified: false });
    if (reason === 'suspended') await church.collection('members').doc(user.uid).update({ status: 'suspended' });
    if (reason === 'changed email') await auth.updateUser(user.uid, { email: `new.${user.email}`, emailVerified: true });
    await onNewsletterCreated.run(event);
    expect((await ref.get()).get('emailSendError')).toBe('newsletter_batch_review_required');
    expect((await queue.get()).data()).toMatchObject({ reviewRequired: true, nextOffset: 0, emails: users.map((u) => u.email) });
    await church.collection('members').doc(user.uid).update({ status: 'active' });
    await auth.updateUser(user.uid, { email: user.email, emailVerified: true, disabled: false });
    await onNewsletterCreated.run(event);
    expect(send).not.toHaveBeenCalled();
  }
);

it('filters an unattempted legacy batch and replays only the saved authorized payload', async () => {
  const { ref, event, users, church } = await publication(3);
  const queue = await legacyQueue(ref, users.map((user) => user.email), false);
  const formerMember = church.collection('members').doc(users[1].uid);
  await formerMember.delete();
  await auth.updateUser(users[2].uid, { disabled: true });
  send.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ error: null });
  await expect(onNewsletterCreated.run(event)).rejects.toThrow('timeout');
  expect((await queue.get()).get('batchEmails')).toEqual([users[0].email]);
  await formerMember.set({ status: 'active' });
  await onNewsletterCreated.run(event);
  expect(send.mock.calls[0][0].map((item: { to: string }) => item.to)).toEqual([users[0].email]);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect((await ref.get()).data()).toMatchObject({ emailSent: true, emailRecipientCount: 1 });
});

it('finishes an unsent batch with no active recipients without calling the provider', async () => {
  const { ref, event, users, church } = await publication();
  await legacyQueue(ref, [users[0].email], false);
  await church.collection('members').doc(users[0].uid).delete();
  await onNewsletterCreated.run(event);
  expect(send).not.toHaveBeenCalled();
  expect((await ref.get()).data()).toMatchObject({ emailSent: true, emailRecipientCount: 0 });
  expect((await ref.collection('delivery').get()).empty).toBe(true);
});
