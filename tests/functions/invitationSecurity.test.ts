import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

const projectId = 'kandilo-2f7a9';
const app = initializeApp({ projectId }, 'invitation-security');
const db = getFirestore(app);
const auth = getAuth(app);
const user = { uid: 'invite-security-user', email: 'invite-security@example.com' };
const churchId = 'invite-security-church';
const inviteId = 'invite-security';
const memberPath = `churches/${churchId}/members/${user.uid}`;

async function accept(invitationId = inviteId): Promise<any> {
  const response = await fetch(`http://127.0.0.1:5008/${projectId}/us-central1/acceptInvitation`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data: { invitationId, __testAuth: user } }),
  });
  const body = await response.json() as any;
  if (body.error) throw Object.assign(new Error(body.error.message), { code: body.error.status });
  return body.result;
}

beforeEach(async () => {
  await Promise.all([
    fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8088'}/emulator/v1/projects/${projectId}/databases/(default)/documents`, { method: 'DELETE' }),
    fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '127.0.0.1:9098'}/emulator/v1/projects/${projectId}/accounts`, { method: 'DELETE' }),
  ]);
  await auth.createUser({ ...user, emailVerified: true, password: 'RegressionPass123!' });
  await db.doc(`churches/${churchId}`).set({ name: 'Invitation parish', isActive: true });
  await db.doc(`churches/${churchId}/members/inviter`).set({ role: 'priest', status: 'active' });
  await db.doc(`invitations/${inviteId}`).set({ churchId, inviteeEmail: user.email, invitedBy: 'inviter', role: 'admin', status: 'pending',
    expiresAt: Timestamp.fromMillis(Date.now() + 86400000) });
});
afterAll(() => deleteApp(app));

describe('Invitation acceptance security', () => {
  it('serializes simultaneous acceptance and permits a safe retry without changing an existing role', async () => {
    const results = await Promise.all([accept(), accept()]);
    expect(results.every((result) => result.success)).toBe(true);
    expect(results.filter((result) => result.alreadyMember)).toHaveLength(1);
    expect((await db.doc(`invitations/${inviteId}`).get()).data()).toMatchObject({ status: 'accepted', acceptedBy: user.uid });
    await db.doc(memberPath).update({ role: 'member' });
    expect(await accept()).toEqual({ success: true, alreadyMember: true });
    expect((await db.doc(memberPath).get()).data()?.role).toBe('member');
  });

  it('rejects a stale verified token after account verification is revoked', async () => {
    await auth.updateUser(user.uid, { emailVerified: false });
    await expect(accept()).rejects.toMatchObject({ code: 'FAILED_PRECONDITION' });
    expect((await db.doc(memberPath).get()).exists).toBe(false);
  });

  it('does not reactivate suspended members or accept invitations from a demoted inviter', async () => {
    await db.doc(memberPath).set({ role: 'member', status: 'suspended' });
    await expect(accept()).rejects.toMatchObject({ code: 'FAILED_PRECONDITION' });
    await db.doc(memberPath).update({ status: 'active' });
    await db.doc(`churches/${churchId}/members/inviter`).update({ role: 'member' });
    await expect(accept()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect((await db.doc(`invitations/${inviteId}`).get()).data()?.status).toBe('pending');
  });

  it('rejects malformed paths and missing expiration instead of accepting a permanent invitation', async () => {
    await expect(accept('invalid/nested/path')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await db.doc(`invitations/${inviteId}`).set({ churchId, inviteeEmail: user.email, invitedBy: 'inviter', role: 'admin', status: 'pending' });
    await expect(accept()).rejects.toMatchObject({ code: 'FAILED_PRECONDITION' });
    expect((await db.doc(memberPath).get()).exists).toBe(false);
  });
});
