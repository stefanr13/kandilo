import { randomUUID } from 'node:crypto';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Exercise the actual callable HTTP gateway with Auth-emulator ID tokens.
// These requests deliberately do not use the test identity headers or __testAuth.
const PROJECT_ID = 'kandilo-2f7a9';
const PASSWORD = 'Local-security-test-only-123!';
const CHURCH_ID = 'security-parish';
const EVENT_ID = 'security-festival';
const RUN_ID = randomUUID().slice(0, 8);
const memberUid = `security-member-${RUN_ID}`;
const SUPER_ADMIN_ENDPOINTS = [
  'getPaymentOperationsReadiness', 'getSuperAdminStats', 'getTaxReceiptAuditEvents',
  'getChurchPaymentSettings', 'updateChurchPaymentSettingsAsSuperAdmin',
  'createChurchStripeConnectAccountAsSuperAdmin', 'createChurch', 'setChurchActiveState',
  'assignChurchMembershipAsSuperAdmin', 'updateChurchAsSuperAdmin', 'promoteSuperAdmin',
];
const PREVERIFICATION_ENDPOINTS = ['listActiveChurches', 'initializePublicChurchProfile', 'sendEmailVerificationEmail', 'unregisterPushToken'];
const PROTECTED_ENDPOINTS = [
  ...SUPER_ADMIN_ENDPOINTS, ...PREVERIFICATION_ENDPOINTS,
  'uploadParishAsset', 'readParishAsset',
  'faithAiChat', 'previewPostTranslations', 'generatePostContent',
  'saveEventPortalSetup', 'getEventDashboardMetrics', 'scanEventTicket',
  'upsertEventMenuItem', 'deleteEventMenuItem', 'updateEventFoodOrderStatus',
  'sendPushNotification', 'sendEventAnnouncement', 'saveEventAppearance',
  'upsertEventCampaign', 'upsertEventPerformer', 'deleteEventPerformer',
  'upsertEventScheduleItem', 'deleteEventScheduleItem', 'upsertEventTicketTier',
  'createEventTicketCheckout', 'getEventTicketPurchase', 'cancelEventTicketCheckout',
  'createStripeCheckoutSession', 'sendTaxReceipt', 'sendCorrectedTaxReceipt',
  'sendAnnualTaxReceipt', 'sendCorrectedAnnualTaxReceipt', 'downloadTaxReceiptPdf',
  'sendChurchAnnualTaxReceipts', 'sendChurchCorrectedAnnualTaxReceipts',
  'joinChurch', 'acceptInvitation', 'sendInvitation', 'registerPushToken',
  'createChurchStripeConnectOnboardingLink', 'getChurchStripeConnectSetupStatus',
];

const app = initializeApp({ projectId: PROJECT_ID }, 'endpoint-security');
const auth = getAuth(app);
const db = getFirestore(app);
const tokens: Record<string, string> = {};

async function signIn(path: string, body: Record<string, unknown>): Promise<string> {
  const response = await fetch(`http://127.0.0.1:9098/identitytoolkit.googleapis.com/v1/accounts:${path}?key=local-security-test`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, returnSecureToken: true }),
  });
  const result = await response.json() as { idToken?: string };
  expect(response.ok).toBe(true);
  expect(result.idToken).toBeTruthy();
  return result.idToken!;
}

async function call(name: string, token?: string, data: Record<string, unknown> = {}) {
  const response = await fetch(`http://127.0.0.1:5008/${PROJECT_ID}/us-central1/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ data }),
  });
  return await response.json() as { result?: Record<string, unknown>; error?: { status: string; message: string } };
}

beforeAll(async () => {
  // Admin SDK writes in this suite must never fall through to a live project.
  expect(process.env.FIREBASE_AUTH_EMULATOR_HOST).toMatch(/^(127\.0\.0\.1|localhost):9098$/);
  expect(process.env.FIRESTORE_EMULATOR_HOST).toMatch(/^(127\.0\.0\.1|localhost):8088$/);
  for (const [actor, verified, superAdmin] of [
    ['member', true, false], ['unverified', false, false], ['superadmin', true, true],
  ] as const) {
    const uid = `security-${actor}-${RUN_ID}`;
    const email = `${uid}@example.com`;
    await auth.createUser({ uid, email, password: PASSWORD, emailVerified: verified });
    if (superAdmin) await auth.setCustomUserClaims(uid, { superAdmin: true });
    tokens[actor] = await signIn('signInWithPassword', { email, password: PASSWORD });
  }
  tokens.anonymous = await signIn('signUp', {});
  await db.doc(`churches/${CHURCH_ID}`).set({ name: 'Security test parish', isActive: true, country: 'US' });
  await db.doc(`churches/${CHURCH_ID}/members/${memberUid}`).set({ role: 'member', status: 'active' });
  // A privileged role in a different parish must not authorize this event.
  await db.doc('churches/security-other').set({ name: 'Other parish', isActive: true });
  await db.doc(`churches/security-other/members/${memberUid}`).set({ role: 'priest', status: 'active' });
  await db.doc(`eventPortals/${EVENT_ID}`).set({ churchId: CHURCH_ID, slug: EVENT_ID, title: 'Security test event', status: 'published' });
});

afterAll(() => deleteApp(app));

describe('Protected endpoint authentication over HTTP', () => {
  it.each(PROTECTED_ENDPOINTS)('%s rejects signed-out, anonymous, and unverified callers as applicable', async (name) => {
    expect((await call(name)).error?.status).toBe('UNAUTHENTICATED');
    expect((await call(name, tokens.anonymous)).error?.status).toBe('PERMISSION_DENIED');
    if (!PREVERIFICATION_ENDPOINTS.includes(name)) {
      const expected = SUPER_ADMIN_ENDPOINTS.includes(name) ? 'PERMISSION_DENIED' : 'FAILED_PRECONDITION';
      expect((await call(name, tokens.unverified)).error?.status).toBe(expected);
    }
  });

  it.each(SUPER_ADMIN_ENDPOINTS)('%s ignores global privileges supplied in request data', async (name) => {
    const result = await call(name, tokens.member, { superAdmin: true, role: 'superAdmin', uid: 'security-superadmin' });
    expect(result.error?.status).toBe('PERMISSION_DENIED');
  });

  it('does not grant global access to a malformed bearer token', async () => {
    // Firebase's emulator skips JWT verification and decodes this into an
    // unverified identity. Our guard must still deny it; production JWT
    // signature verification needs a separate deployed-environment check.
    const result = await call('getSuperAdminStats', 'not-a-firebase-token');
    expect(result.error?.status).toBe('PERMISSION_DENIED');
    expect(result.result).toBeUndefined();
  });

  it('allows the intended preverification operations and a genuine superadmin claim', async () => {
    expect((await call('listActiveChurches', tokens.unverified)).error).toBeUndefined();
    expect((await call('sendEmailVerificationEmail', tokens.unverified)).error).toBeUndefined();
    expect((await call('unregisterPushToken', tokens.unverified, { token: 'security-token-not-registered' })).error).toBeUndefined();
    expect((await call('getChurchPaymentSettings', tokens.superadmin, { churchId: CHURCH_ID })).error).toBeUndefined();
  });

  it.each([
    ['getEventDashboardMetrics', { eventId: EVENT_ID }],
    ['scanEventTicket', { eventId: EVENT_ID, code: 'SECURITY-TEST', confirmReEntry: false }],
    ['upsertEventTicketTier', { eventId: EVENT_ID }],
    ['deleteEventPerformer', { eventId: EVENT_ID, itemId: 'security-performer' }],
    ['deleteEventScheduleItem', { eventId: EVENT_ID, itemId: 'security-schedule' }],
    ['upsertEventMenuItem', { eventId: EVENT_ID }],
    ['deleteEventMenuItem', { eventId: EVENT_ID, menuItemId: 'security-menu' }],
    ['getChurchStripeConnectSetupStatus', { churchId: CHURCH_ID }],
  ] as const)('%s does not inherit staff access from another parish', async (name, data) => {
    const result = await call(name, tokens.member, data);
    expect(result.error?.status).toBe('PERMISSION_DENIED');
  });

  it('does not return another buyer’s ticket purchase or allow its cancellation', async () => {
    const purchaseId = randomUUID();
    await db.doc(`eventTicketPurchases/${purchaseId}`).set({ userId: 'security-another-buyer', eventId: EVENT_ID, status: 'paid' });
    for (const [endpoint, status] of [['getEventTicketPurchase', 'PERMISSION_DENIED'], ['cancelEventTicketCheckout', 'NOT_FOUND']]) {
      expect((await call(endpoint, tokens.member, { purchaseId, eventId: EVENT_ID })).error?.status).toBe(status);
    }
  });
});
