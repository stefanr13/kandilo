import { DocumentData, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { getResend } from '../shared/clients';
import { db, auth } from '../shared/firebase';
import { initialUserProfile } from '../onUserCreated';
import { SCHEDULE_REGION } from '../shared/regions';
import {
  assertFreshAppCheck,
  assertActiveChurchRole,
  assertVerifiedNonAnonymousUser,
  checkRateLimit,
  normalizeEmail,
  replayProtectedCallableOptions,
} from '../shared/security';
import { sanitizedErrorContext } from '../shared/logging';
import { renderInvitationEmail } from '../shared/emailTemplates';
import { assertEmail, assertNonEmptyString, callableDataRecord } from '../shared/validation';

const DEFAULT_APP_URL = 'https://app.kandilo.org';
const DEFAULT_MOBILE_APP_URL = 'kandilo://app/';
const MAX_SELF_JOIN_CHURCHES = 3;

function getAppUrl(): string {
  return process.env.APP_URL?.trim() || DEFAULT_APP_URL;
}

function getMobileAppUrl(): string {
  return process.env.MOBILE_APP_URL?.trim() || DEFAULT_MOBILE_APP_URL;
}

function getChurchLocation(church: DocumentData): string {
  return (
    [church.city, church.state].filter((value) => typeof value === 'string' && value).join(', ') ||
    church.location ||
    ''
  );
}

export const joinChurch = onCall({ ...replayProtectedCallableOptions, secrets: [] }, async (request) => {
  assertFreshAppCheck(request);
  assertVerifiedNonAnonymousUser(request);

  const { churchId: rawChurchId } = callableDataRecord(request.data);
  const churchId = assertNonEmptyString(rawChurchId, 128, 'churchId');
  if (churchId.includes('/')) throw new HttpsError('invalid-argument', 'churchId is not valid.');
  const uid = request.auth!.uid;
  const userRecord = await auth.getUser(uid);
  if (userRecord.disabled || !userRecord.emailVerified || !userRecord.email) {
    throw new HttpsError('failed-precondition', 'Please verify your email address first.');
  }
  await checkRateLimit(uid, 'joinChurch', 6, 60 * 60 * 1000);

  return db.runTransaction(async (tx) => {
    const userRef = db.collection('users').doc(uid);
    const memberRef = db.collection('churches').doc(churchId).collection('members').doc(uid);
    const [churchDoc, existingMember, profileDoc] = await Promise.all([
      tx.get(db.collection('churches').doc(churchId)),
      tx.get(memberRef),
      // Serialize simultaneous self-joins through the user's profile document.
      tx.get(userRef),
    ]);
    if (!churchDoc.exists) throw new HttpsError('not-found', 'Church not found.');
    const church = churchDoc.data()!;
    if (church.isActive !== true) {
      throw new HttpsError('failed-precondition', 'This church is not currently accepting memberships.');
    }
    if (existingMember.exists) {
      if (existingMember.data()?.status !== 'active') {
        throw new HttpsError('failed-precondition', 'This membership is not active.');
      }
      return { success: true, alreadyMember: true };
    }
    const memberships = await tx.get(userRef.collection('churchMemberships')
      .where('status', '==', 'active'));
    // Legacy memberships can lack churchActive, and fanout can lag a parish closure.
    if (memberships.size >= MAX_SELF_JOIN_CHURCHES) {
      const parishes = await tx.getAll(
        ...memberships.docs.map((membership) => db.collection('churches').doc(membership.id)),
        { fieldMask: ['isActive'] }
      );
      if (parishes.filter((parish) => parish.get('isActive') === true).length >= MAX_SELF_JOIN_CHURCHES) {
        throw new HttpsError('resource-exhausted', 'You can join up to 3 churches. Leave a church before joining another.');
      }
    }
    const now = FieldValue.serverTimestamp();
    tx.set(memberRef, {
      userId: uid, churchId, role: 'member', status: 'active',
      displayName: userRecord.displayName ?? userRecord.email!,
      email: userRecord.email!, photoURL: userRecord.photoURL ?? '',
      joinedAt: now, showInDirectory: profileDoc.data()?.showInDirectory === true,
    });
    tx.set(userRef.collection('churchMemberships').doc(churchId), {
      churchId, churchName: church.name ?? '', location: getChurchLocation(church),
      imageURL: church.imageURL ?? '', role: 'member', status: 'active',
      churchActive: true, joinedAt: now,
    });
    tx.set(userRef, {
      ...(!profileDoc.exists && initialUserProfile(userRecord)),
      membershipsUpdatedAt: now,
    }, { merge: true });
    return { success: true };
  });
});

export const acceptInvitation = onCall({ ...replayProtectedCallableOptions, secrets: [] }, async (request) => {
  assertFreshAppCheck(request);
  assertVerifiedNonAnonymousUser(request, 'A verified, non-anonymous account is required to accept invitations.');

  const { invitationId: rawInvitationId } = callableDataRecord(request.data);
  const invitationId = assertNonEmptyString(rawInvitationId, 128, 'invitationId');
  if (invitationId.includes('/')) throw new HttpsError('invalid-argument', 'invitationId is not valid.');
  const uid = request.auth!.uid;
  const userRecord = await auth.getUser(uid);
  if (userRecord.disabled || !userRecord.emailVerified || !userRecord.email) {
    throw new HttpsError('failed-precondition', 'An active account with a verified email address is required.');
  }
  await checkRateLimit(uid, 'acceptInvitation', 20);

  const inviteRef = db.collection('invitations').doc(invitationId);
  return db.runTransaction(async (tx) => {
    const inviteDoc = await tx.get(inviteRef);
    if (!inviteDoc.exists) throw new HttpsError('not-found', 'Invitation not found.');
    const invite = inviteDoc.data()!;
    if (typeof invite.inviteeEmail !== 'string'
      || normalizeEmail(userRecord.email!) !== normalizeEmail(invite.inviteeEmail)) {
      throw new HttpsError('permission-denied', 'This invitation was sent to a different email address.');
    }
    const { churchId, role, invitedBy: inviterUid } = invite;
    if (typeof churchId !== 'string' || !churchId || churchId.includes('/')
      || typeof inviterUid !== 'string' || !inviterUid || inviterUid.includes('/')) {
      throw new HttpsError('failed-precondition', 'Invitation metadata is incomplete.');
    }
    if (!['member', 'admin', 'treasurer'].includes(role)) {
      throw new HttpsError('failed-precondition', 'Invitation role is invalid.');
    }

    const churchRef = db.collection('churches').doc(churchId);
    const memberRef = churchRef.collection('members').doc(uid);
    const [churchDoc, existingMember, inviterDoc] = await Promise.all([
      tx.get(churchRef), tx.get(memberRef), tx.get(churchRef.collection('members').doc(inviterUid)),
    ]);
    // A lost success response can be retried without creating or changing a membership.
    if (invite.status === 'accepted' && invite.acceptedBy === uid && existingMember.data()?.status === 'active') {
      return { success: true, alreadyMember: true };
    }
    if (invite.status !== 'pending') {
      throw new HttpsError('failed-precondition', 'This invitation is no longer pending.');
    }
    if (!(invite.expiresAt instanceof Timestamp)) {
      throw new HttpsError('failed-precondition', 'Invitation expiry is missing or invalid.');
    }
    if (invite.expiresAt.toMillis() <= Date.now()) {
      throw new HttpsError('deadline-exceeded', 'This invitation has expired.');
    }
    const church = churchDoc.data();
    if (!church) throw new HttpsError('not-found', 'Church not found.');
    if (church.isActive !== true) {
      throw new HttpsError('failed-precondition', 'This church is not currently accepting memberships.');
    }
    const inviterMembership = inviterDoc.data();
    if (inviterMembership?.status !== 'active' || !['admin', 'priest'].includes(inviterMembership.role)) {
      throw new HttpsError('permission-denied', 'This invitation is no longer valid.');
    }
    if ((role === 'admin' || role === 'treasurer') && inviterMembership.role !== 'priest') {
      throw new HttpsError('permission-denied', 'Only priests may invite elevated parish roles.');
    }
    if (existingMember.exists && existingMember.data()?.status !== 'active') {
      throw new HttpsError('failed-precondition', 'This membership is not active.');
    }

    const now = FieldValue.serverTimestamp();
    if (!existingMember.exists) {
      tx.set(memberRef, {
        userId: uid, churchId, role, status: 'active',
        displayName: userRecord.displayName ?? '', email: userRecord.email!,
        photoURL: userRecord.photoURL ?? '', joinedAt: now,
      });
      tx.set(db.collection('users').doc(uid).collection('churchMemberships').doc(churchId), {
        churchId, churchName: church.name ?? '', location: getChurchLocation(church),
        imageURL: church.imageURL ?? '', role, status: 'active', churchActive: true, joinedAt: now,
      });
    }
    tx.update(inviteRef, { status: 'accepted', acceptedAt: now, acceptedBy: uid });
    return existingMember.exists ? { success: true, alreadyMember: true } : { success: true };
  });
});

export const sendInvitation = onCall({ ...replayProtectedCallableOptions, secrets: ['RESEND_API_KEY'] }, async (request) => {
  assertFreshAppCheck(request);
  assertVerifiedNonAnonymousUser(request, 'A verified, non-anonymous account is required to invite members.');
  await checkRateLimit(request.auth!.uid, 'sendInvitation', 5);

  const { churchId: rawChurchId, inviteeEmail: rawInviteeEmail, role = 'member' } = callableDataRecord(request.data);

  const churchId = assertNonEmptyString(rawChurchId, 128, 'churchId');
  if (churchId.includes('/')) throw new HttpsError('invalid-argument', 'churchId is not valid.');
  const normalizedInviteeEmail = assertEmail(
    assertNonEmptyString(rawInviteeEmail, 254, 'inviteeEmail'),
    'inviteeEmail'
  );

  if (role !== 'member' && role !== 'admin' && role !== 'treasurer') {
    throw new HttpsError('invalid-argument', 'role must be member, treasurer, or admin.');
  }

  const callerMembership = await assertActiveChurchRole(
    churchId,
    request.auth!.uid,
    ['admin', 'priest'],
    'Only active admins and priests can invite members.'
  );
  const callerRole = callerMembership.role;
  if ((role === 'admin' || role === 'treasurer') && callerRole !== 'priest') {
    throw new HttpsError('permission-denied', 'Only priests can invite elevated parish roles.');
  }

  await checkRateLimit(churchId, 'sendInvitationByChurch', 30, 60 * 60 * 1000);

  const churchDoc = await db.collection('churches').doc(churchId).get();
  if (!churchDoc.exists) {
    throw new HttpsError('not-found', 'Church not found.');
  }
  if (churchDoc.data()?.isActive !== true) {
    throw new HttpsError('failed-precondition', 'Inactive churches cannot issue invitations.');
  }
  const churchName: string = churchDoc.data()?.name ?? 'your parish';

  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 14);

  const inviteRef = await db.collection('invitations').add({
    churchId,
    churchName,
    invitedBy: request.auth!.uid,
    invitedByName: callerMembership.displayName ?? '',
    inviteeEmail: normalizedInviteeEmail,
    role,
    status: 'pending',
    emailDeliveryStatus: 'pending',
    createdAt: FieldValue.serverTimestamp(),
    expiresAt,
  });

  const appUrl = getAppUrl();
  const inviteUrl = `${appUrl}/join/${inviteRef.id}`;
  const mobileInviteUrl = `${getMobileAppUrl().replace(/\/$/, '')}/join/${inviteRef.id}`;

  try {
    const resend = getResend();
    const expiresLabel = expiresAt.toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    });
    const email = renderInvitationEmail({
      churchName,
      inviteUrl,
      mobileInviteUrl,
      role,
      invitedByName: callerMembership.displayName ?? '',
      expiresLabel,
    });
    const response = await resend.emails.send({
      from: 'Kandilo <invite@kandilo.org>',
      to: normalizedInviteeEmail,
      subject: email.subject,
      html: email.html,
      text: email.text,
    });
    if (response.error) {
      console.error('Invitation email provider rejected request.', {
        errorName: response.error.name ?? 'ResendError',
      });
      throw new Error('Invitation email provider rejected request.');
    }
    await inviteRef.update({
      emailDeliveryStatus: 'sent',
      emailSentAt: FieldValue.serverTimestamp(),
      emailProviderId: response.data?.id ?? '',
    });
  } catch (err) {
    console.error('Invitation email failed:', sanitizedErrorContext(err));
    await inviteRef.update({
      emailDeliveryStatus: 'failed',
      emailFailureAt: FieldValue.serverTimestamp(),
    });
    return {
      success: true,
      invitationId: inviteRef.id,
      inviteUrl,
      emailSent: false,
    };
  }

  return { success: true, invitationId: inviteRef.id, inviteUrl, emailSent: true };
});

export const cleanupExpiredInvitations = onSchedule({ schedule: 'every 24 hours', region: SCHEDULE_REGION }, async () => {
  const now = new Date();
  const snap = await db
    .collection('invitations')
    .where('status', '==', 'pending')
    .where('expiresAt', '<', now)
    .get();

  if (snap.empty) return;

  let expiredCount = 0;
  for (const doc of snap.docs) {
    // Recheck at commit time so cleanup cannot expire a concurrently accepted invite.
    const expired = await db.runTransaction(async (tx) => {
      const current = (await tx.get(doc.ref)).data();
      if (current?.status !== 'pending' || !(current.expiresAt instanceof Timestamp)
        || current.expiresAt.toMillis() >= now.getTime()) return false;
      tx.update(doc.ref, { status: 'expired' });
      return true;
    });
    if (expired) expiredCount++;
  }

  console.log(`Marked ${expiredCount} invitation(s) as expired.`);
});
