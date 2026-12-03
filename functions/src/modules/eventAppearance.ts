import { FieldValue } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { db } from '../shared/firebase';
import { assertFreshAppCheck, assertVerifiedNonAnonymousUser, checkRateLimit, replayProtectedCallableOptions } from '../shared/security';
import { callableDataRecord } from '../shared/validation';
import { eventImageUrl, validateEventAppearance } from '../shared/eventAppearance';
import { isFunctionsEmulatorTestMode } from '../shared/emulatorTest';

export const saveEventAppearance = onCall(replayProtectedCallableOptions, async (request) => {
  assertFreshAppCheck(request);
  assertVerifiedNonAnonymousUser(request);
  await checkRateLimit(request.auth!.uid, 'saveEventAppearance', 30);
  const input = callableDataRecord(request.data);
  if (typeof input.eventId !== 'string' || !/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(input.eventId)
    || typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) {
    throw new HttpsError('invalid-argument', 'Choose a saved event and its current appearance version.');
  }
  let appearance, heroImageURL;
  try {
    appearance = validateEventAppearance(input.appearance, isFunctionsEmulatorTestMode());
    heroImageURL = eventImageUrl(input.heroImageURL, isFunctionsEmulatorTestMode());
  } catch (error) { throw new HttpsError('invalid-argument', error instanceof Error ? error.message : 'Invalid appearance settings.'); }
  const ref = db.collection('eventPortals').doc(input.eventId);
  const revision = await db.runTransaction(async (tx) => {
    const event = await tx.get(ref);
    const churchId = event.get('churchId');
    if (!event.exists || typeof churchId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(churchId)) throw new HttpsError('not-found', 'Event not found.');
    const [church, member] = await Promise.all([
      tx.get(db.doc(`churches/${churchId}`)), tx.get(db.doc(`churches/${churchId}/members/${request.auth!.uid}`)),
    ]);
    if (church.get('isActive') !== true || member.get('status') !== 'active' || !['admin', 'priest'].includes(member.get('role'))) {
      throw new HttpsError('permission-denied', 'Only active parish admins and priests can change this event’s appearance.');
    }
    if (event.get('status') === 'archived') throw new HttpsError('failed-precondition', 'Archived events cannot be edited.');
    const current = event.get('appearanceRevision') ?? 0;
    if (current !== input.expectedRevision) throw new HttpsError('aborted', 'Another administrator updated the appearance. Reload the saved design before making changes.');
    tx.update(ref, { appearance, heroImageURL, appearanceRevision: current + 1, updatedAt: FieldValue.serverTimestamp() });
    return current + 1;
  });
  return { success: true, revision };
});
