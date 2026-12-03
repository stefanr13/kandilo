import { FieldValue } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { db } from '../shared/firebase';
import { assertFreshAppCheck, assertVerifiedNonAnonymousUser, checkRateLimit, replayProtectedCallableOptions } from '../shared/security';
import { assertBoolean, assertIntegerInRange, assertNonEmptyString, callableDataRecord } from '../shared/validation';
import { donationCurrencyForChurch } from './giving/helpers';

export const upsertEventCampaign = onCall(replayProtectedCallableOptions, async (request) => {
  assertFreshAppCheck(request);
  assertVerifiedNonAnonymousUser(request);
  await checkRateLimit(request.auth!.uid, 'upsertEventCampaign', 30);
  const input = callableDataRecord(request.data);
  const eventId = assertNonEmptyString(input.eventId, 128, 'eventId');
  const campaignId = input.campaignId === undefined ? '' : assertNonEmptyString(input.campaignId, 128, 'campaignId');
  if (!/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(eventId) || (campaignId && !/^[A-Za-z0-9_-]{1,128}$/.test(campaignId))) {
    throw new HttpsError('invalid-argument', 'Invalid event or campaign ID.');
  }
  const title = assertNonEmptyString(input.title, 120, 'title');
  const description = typeof input.description === 'string' ? input.description.trim() : '';
  if (description.length > 3000) throw new HttpsError('invalid-argument', 'Description is too long.');
  const suggestedAmountCents = assertIntegerInRange(input.suggestedAmountCents, 50, 1_000_000, 'suggestedAmountCents');
  const active = assertBoolean(input.active, 'active');
  const eventRef = db.collection('eventPortals').doc(eventId);
  const campaignRef = campaignId ? db.collection('eventCampaigns').doc(campaignId) : db.collection('eventCampaigns').doc();
  await db.runTransaction(async (tx) => {
    const event = await tx.get(eventRef);
    const churchId = event.get('churchId');
    if (!event.exists || typeof churchId !== 'string') throw new HttpsError('not-found', 'Event not found.');
    const [church, member, existing] = await Promise.all([
      tx.get(db.doc(`churches/${churchId}`)),
      tx.get(db.doc(`churches/${churchId}/members/${request.auth!.uid}`)),
      tx.get(campaignRef),
    ]);
    if (!church.exists || church.get('isActive') !== true || member.get('status') !== 'active' || !['admin', 'priest'].includes(member.get('role'))) {
      throw new HttpsError('permission-denied', 'Only active parish admins and priests can edit campaigns.');
    }
    if (event.get('status') === 'archived') throw new HttpsError('failed-precondition', 'Archived event campaigns cannot be changed.');
    if (campaignId && (!existing.exists || existing.get('eventId') !== eventId)) throw new HttpsError('not-found', 'Campaign not found.');
    if (!existing.exists) {
      const campaigns = await tx.get(db.collection('eventCampaigns').where('eventId', '==', eventId).limit(500));
      if (campaigns.size >= 500) throw new HttpsError('resource-exhausted', 'This event has reached its campaign limit.');
    }
    tx.set(campaignRef, {
      eventId, title, description, suggestedAmountCents, active,
      currency: donationCurrencyForChurch(church.data()!).toUpperCase(),
      updatedAt: FieldValue.serverTimestamp(), updatedBy: request.auth!.uid,
      ...(!existing.exists ? { createdAt: FieldValue.serverTimestamp() } : {}),
    }, { merge: true });
    tx.update(eventRef, { commerceUpdatedAt: FieldValue.serverTimestamp() });
  });
  return { success: true, campaignId: campaignRef.id };
});
