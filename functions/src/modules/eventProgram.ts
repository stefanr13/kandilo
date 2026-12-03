import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { HttpsError, onCall, type CallableRequest } from 'firebase-functions/v2/https';
import { db } from '../shared/firebase';
import { assertFreshAppCheck, assertVerifiedNonAnonymousUser, checkRateLimit, replayProtectedCallableOptions } from '../shared/security';
import { assertBoolean, assertHttpsUrl, assertNonEmptyString, callableDataRecord } from '../shared/validation';

const MAX_PROGRAM_ROWS = 500;
const ROW_ID = /^[A-Za-z0-9_-]{1,128}$/;

function optionalText(value: unknown, max: number, field: string): string {
  if (value === undefined || value === '') return '';
  if (typeof value !== 'string' || value.trim().length > max) throw new HttpsError('invalid-argument', `${field} is too long or invalid.`);
  return value.trim();
}

function httpsUrl(value: unknown, field: string): string {
  const text = optionalText(value, 2000, field);
  if (!text) return '';
  const url = new URL(assertHttpsUrl(text, field));
  if (url.username || url.password) throw new HttpsError('invalid-argument', `${field} must not include credentials.`);
  return url.toString();
}

function date(value: unknown, field: string): Timestamp {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new HttpsError('invalid-argument', `${field} must be a date with a timezone.`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms < 946684800000 || ms > 4133980800000) throw new HttpsError('invalid-argument', `${field} is invalid.`);
  return Timestamp.fromMillis(ms);
}

async function saveProgram(request: CallableRequest, kind: 'performer' | 'schedule', remove: boolean) {
  assertFreshAppCheck(request);
  assertVerifiedNonAnonymousUser(request);
  await checkRateLimit(request.auth!.uid, 'editEventProgram', 60);
  const input = callableDataRecord(request.data);
  const eventId = assertNonEmptyString(input.eventId, 64, 'eventId');
  const itemId = input.itemId === undefined ? '' : assertNonEmptyString(input.itemId, 128, 'itemId');
  if (!/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(eventId) || (itemId && !ROW_ID.test(itemId)) || (remove && !itemId)) {
    throw new HttpsError('invalid-argument', 'Event or item ID is invalid.');
  }
  const collectionName = kind === 'performer' ? 'eventPerformers' : 'eventScheduleItems';
  const ref = itemId ? db.collection(collectionName).doc(itemId) : db.collection(collectionName).doc();
  const eventRef = db.collection('eventPortals').doc(eventId);
  let fields: Record<string, unknown> = {};
  if (!remove) {
    fields = {
      eventId,
      description: optionalText(input.description, 3000, 'description'),
      imageURL: httpsUrl(input.imageURL, 'imageURL'),
      published: assertBoolean(input.published, 'published'),
    };
    if (kind === 'performer') {
      if (!Array.isArray(input.links) || input.links.length > 5) throw new HttpsError('invalid-argument', 'Choose up to five performer links.');
      fields = { ...fields, name: assertNonEmptyString(input.name, 160, 'name'), subtitle: optionalText(input.subtitle, 200, 'subtitle'),
        links: [...new Set(input.links.map((link) => httpsUrl(link, 'link')).filter(Boolean))] };
    } else {
      if (!Array.isArray(input.performerIds) || input.performerIds.length > 20 || input.performerIds.some((id) => typeof id !== 'string' || !ROW_ID.test(id))) {
        throw new HttpsError('invalid-argument', 'Choose up to twenty valid performers.');
      }
      fields = { ...fields, title: assertNonEmptyString(input.title, 160, 'title'), startTime: date(input.startTime, 'startTime'), endTime: date(input.endTime, 'endTime'),
        stage: optionalText(input.stage, 120, 'stage'), location: optionalText(input.location, 180, 'location'), performerIds: [...new Set(input.performerIds)] };
    }
  }
  await db.runTransaction(async (tx) => {
    const event = await tx.get(eventRef);
    const churchId = event.get('churchId');
    if (!event.exists || typeof churchId !== 'string' || !ROW_ID.test(churchId)) throw new HttpsError('not-found', 'Event not found.');
    const [church, member, existing] = await Promise.all([
      tx.get(db.doc(`churches/${churchId}`)), tx.get(db.doc(`churches/${churchId}/members/${request.auth!.uid}`)), tx.get(ref),
    ]);
    if (!church.exists || church.get('isActive') !== true || member.get('status') !== 'active' || !['admin', 'priest'].includes(member.get('role'))) {
      throw new HttpsError('permission-denied', 'Only active parish admins and priests can edit the program.');
    }
    if (event.get('status') === 'archived') throw new HttpsError('failed-precondition', 'Archived event programs cannot be changed.');
    if (itemId && (!existing.exists || existing.get('eventId') !== eventId)) throw new HttpsError('not-found', 'Program item not found.');
    if (!remove && !existing.exists) {
      const rows = await tx.get(db.collection(collectionName).where('eventId', '==', eventId).limit(MAX_PROGRAM_ROWS));
      if (rows.size >= MAX_PROGRAM_ROWS) throw new HttpsError('resource-exhausted', 'This event has reached its program item limit.');
    }
    if (!remove && kind === 'schedule') {
      const start = fields.startTime as Timestamp;
      const end = fields.endTime as Timestamp;
      const eventStart = event.get('startsAt');
      const eventEnd = event.get('endsAt');
      if (!(eventStart instanceof Timestamp) || !(eventEnd instanceof Timestamp) || start.toMillis() >= end.toMillis()
        || start.toMillis() < eventStart.toMillis() || end.toMillis() > eventEnd.toMillis()) {
        throw new HttpsError('invalid-argument', 'Schedule times must be ordered and within the saved event dates.');
      }
      for (const id of fields.performerIds as string[]) {
        const performer = await tx.get(db.collection('eventPerformers').doc(id));
        if (!performer.exists || performer.get('eventId') !== eventId) throw new HttpsError('invalid-argument', 'A selected performer does not belong to this event.');
        if (fields.published && !performer.get('published')) throw new HttpsError('failed-precondition', 'Publish the selected performers before publishing this schedule item.');
      }
    }
    if (kind === 'performer' && (remove || !fields.published)) {
      const schedule = await tx.get(db.collection('eventScheduleItems').where('eventId', '==', eventId).limit(MAX_PROGRAM_ROWS + 1));
      if (schedule.size > MAX_PROGRAM_ROWS) throw new HttpsError('failed-precondition', 'Review the oversized event schedule before removing a performer.');
      if (schedule.docs.some((row) => Array.isArray(row.get('performerIds')) && row.get('performerIds').includes(ref.id) && (remove || row.get('published')))) {
        throw new HttpsError('failed-precondition', 'Remove this performer from the related schedule items first.');
      }
    }
    if (remove) tx.delete(ref);
    else tx.set(ref, { ...fields, updatedAt: FieldValue.serverTimestamp(), updatedBy: request.auth!.uid,
      ...(!existing.exists ? { createdAt: FieldValue.serverTimestamp() } : {}) }, { merge: true });
    // Shared event write serializes row limits and performer references against
    // concurrent program edits without leaving orphaned schedule associations.
    tx.update(eventRef, { programUpdatedAt: FieldValue.serverTimestamp() });
  });
  return { success: true, itemId: ref.id };
}

export const upsertEventPerformer = onCall(replayProtectedCallableOptions, (request) => saveProgram(request, 'performer', false));
export const deleteEventPerformer = onCall(replayProtectedCallableOptions, (request) => saveProgram(request, 'performer', true));
export const upsertEventScheduleItem = onCall(replayProtectedCallableOptions, (request) => saveProgram(request, 'schedule', false));
export const deleteEventScheduleItem = onCall(replayProtectedCallableOptions, (request) => saveProgram(request, 'schedule', true));
