import { createHash, randomUUID } from 'node:crypto';
import { beforeAll, expect, it, vi } from 'vitest';
import { auth, db } from '../../functions/src/shared/firebase';
import { notifyChurchMembers } from '../../functions/src/shared/notify';

const multicast = vi.hoisted(() => vi.fn());
vi.mock('../../functions/src/shared/firebase', async (original) => ({
  ...await original<typeof import('../../functions/src/shared/firebase')>(),
  fcm: { sendEachForMulticast: multicast },
}));
// Exercise real recipient resolution with a local database and a fake provider.
vi.mock('../../functions/src/shared/emulatorTest', () => ({ isFunctionsEmulatorTestMode: () => false }));
beforeAll(() => {
  if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST) throw new Error('Push tests require Firestore and Auth emulators.');
});

it('reports no eligible devices, partial delivery, complete delivery, and a failed batch', async () => {
  const parish = randomUUID();
  const notify = () => notifyChurchMembers(parish, 'Reminder', 'Service starts soon.');
  expect(await notify()).toEqual({ sent: 0, failed: 0 });
  expect(multicast).not.toHaveBeenCalled();
  const uid = randomUUID();
  await auth.createUser({ uid, email: `${uid}@example.com`, emailVerified: true });
  const tokens = [randomUUID(), randomUUID()];
  const batch = db.batch();
  batch.set(db.doc(`churches/${parish}/members/${uid}`), { status: 'active' });
  batch.set(db.doc(`users/${uid}`), { fcmTokens: tokens });
  for (const token of tokens) {
    const id = createHash('sha256').update(token).digest('hex');
    batch.set(db.doc(`pushTokenOwners/${id}`), { userId: uid });
  }
  await batch.commit();
  multicast.mockResolvedValueOnce({ successCount: 1, failureCount: 1, responses: [{ success: true }, { success: false }] });
  expect(await notify()).toEqual({ sent: 1, failed: 1 });
  multicast.mockResolvedValueOnce({ successCount: 2, failureCount: 0, responses: [{ success: true }, { success: true }] });
  expect(await notify()).toEqual({ sent: 2, failed: 0 });
  multicast.mockRejectedValueOnce(new Error('provider unavailable'));
  expect(await notify()).toEqual({ sent: 0, failed: 2 });
  await auth.updateUser(uid, { disabled: true });
  expect(await notify()).toEqual({ sent: 0, failed: 0 });
  expect(multicast).toHaveBeenCalledTimes(3);
});
