import { randomUUID } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { db } from '../../functions/src/shared/firebase';
import { onNewsletterCreated, onNewsletterPublished } from '../../functions/src/modules/churchNotifications';

const { send, recipients, notify } = vi.hoisted(() => ({
  send: vi.fn(), recipients: vi.fn(), notify: vi.fn(),
}));
vi.mock('../../functions/src/shared/clients', () => ({ getResend: () => ({ batch: { send } }) }));
vi.mock('../../functions/src/shared/notify', () => ({ notifyChurchMembers: notify }));
vi.mock('../../functions/src/shared/security', async (original) => ({
  ...await original<typeof import('../../functions/src/shared/security')>(), getPrimaryEmailsForUids: recipients,
}));

beforeEach(() => vi.resetAllMocks());

async function publication() {
  const id = randomUUID();
  // Invoke the trigger directly so the test controls redelivery after a provider failure.
  const ref = db.collection('newsletterDeliveryTests').doc(id);
  await db.collection('churches').doc(id).set({ name: 'Test parish', isActive: true });
  await ref.set({ churchId: id, status: 'published', title: 'Weekly bulletin' });
  const event = { data: await ref.get(), params: { newsletterId: id } } as Parameters<typeof onNewsletterCreated.run>[0];
  return { id, ref, event };
}

it('resumes a failed newsletter batch with the same recipients and key and only publishes one notification', async () => {
  const { id, ref, event } = await publication();
  recipients.mockResolvedValue(Array.from({ length: 51 }, (_, i) => `reader${i}@example.com`));
  send.mockResolvedValueOnce({ error: null }).mockResolvedValueOnce({ error: { name: 'temporary' } }).mockResolvedValue({ error: null });
  await expect(onNewsletterCreated.run(event)).rejects.toThrow('Newsletter email could not be sent');
  expect((await ref.collection('delivery').get()).docs[0].get('nextOffset')).toBe(50);
  await ref.update({ title: 'Revised after publication' });
  await onNewsletterCreated.run(event);
  await onNewsletterCreated.run(event);
  expect(send.mock.calls.map(([batch]) => batch.length)).toEqual([50, 1, 1]);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[2]);
  expect(send.mock.calls[0][1].idempotencyKey).not.toBe(send.mock.calls[1][1].idempotencyKey);
  expect(recipients).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledTimes(1);
  expect((await db.collection('notifications').where('newsletterId', '==', id).get()).size).toBe(1);
  expect((await ref.get()).data()).toMatchObject({ emailSent: true, emailRecipientCount: 51 });
  expect((await ref.collection('delivery').get()).empty).toBe(true);
});

it('honors another trigger’s active claim and leaves an ambiguous batch for review beyond the provider retry window', async () => {
  const { id, ref, event } = await publication();
  recipients.mockResolvedValue(['reader@example.com']);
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
