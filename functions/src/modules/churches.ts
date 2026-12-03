import { onDocumentWritten } from 'firebase-functions/v2/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { db } from '../shared/firebase';
import { FIRESTORE_REGION } from '../shared/regions';
import { appCheckCallableOptions, assertNonAnonymousUser, checkRateLimit } from '../shared/security';

import { parseTaxReceiptSettings } from './giving/helpers';
import { callableDataRecord } from '../shared/validation';

const DISCOVER_CHURCH_LIMIT = 100;

function safeString(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function churchLocation(data: FirebaseFirestore.DocumentData): string {
  const legacyLocation = safeString(data.location, 160);
  if (legacyLocation) {
    return legacyLocation;
  }

  const city = safeString(data.city, 80);
  const state = safeString(data.state, 80);
  if (city && state) {
    return `${city}, ${state}`;
  }
  return city || state;
}

export const listActiveChurches = onCall(appCheckCallableOptions, async (request) => {
  assertNonAnonymousUser(request, 'A non-anonymous account is required to browse churches.');
  await checkRateLimit(request.auth!.uid, 'listActiveChurches', 60, 60 * 1000);

  const snapshot = await db
    .collection('churches')
    .where('isActive', '==', true)
    .limit(DISCOVER_CHURCH_LIMIT)
    .get();

  const churches = snapshot.docs
    .map((doc) => {
      const data = doc.data();
      return {
        id: doc.id,
        name: safeString(data.name, 160),
        location: churchLocation(data),
        imageURL: safeString(data.imageURL, 1000),
        contactEmail: safeString(data.contactEmail, 254),
        phone: safeString(data.phone, 80),
        isVerified: data.isVerified === true,
        isActive: true,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  return { churches };
});

function receiptIssuanceState(church: FirebaseFirestore.DocumentData): string {
  const settings = church.taxReceiptSettings;
  if (settings?.enabled !== true) return 'disabled';
  if (settings.jurisdiction !== 'US' && settings.jurisdiction !== 'CA') return 'unsupported_jurisdiction';
  if (settings.eligibilityConfirmed !== true) return 'eligibility_unconfirmed';
  try {
    return parseTaxReceiptSettings(church) ? 'ready' : 'disabled';
  } catch (error) {
    if (error instanceof HttpsError && error.code === 'failed-precondition') return 'missing_required_details';
    throw error;
  }
}

// Read the current source in a transaction so delayed trigger deliveries cannot
// restore a previous profile or republish a disabled parish.
async function syncPublicProfile(churchId: string) {
  const church = db.collection('churches').doc(churchId);
  const profile = church.collection('public').doc('profile');
  await db.runTransaction(async (tx) => {
    const data = (await tx.get(church)).data();
    if (data?.isActive !== true) {
      tx.delete(profile);
      return;
    }
    tx.set(profile, {
      name: safeString(data.name, 160), location: churchLocation(data),
      city: safeString(data.city, 80), state: safeString(data.state, 80),
      country: safeString(data.country, 80), timezone: safeString(data.timezone, 80),
      imageURL: safeString(data.imageURL, 1000), contactEmail: safeString(data.contactEmail, 254),
      phone: safeString(data.phone, 80), website: safeString(data.website, 1000),
      isActive: true, isVerified: data.isVerified === true, showSaintDays: data.showSaintDays === true,
      receiptIssuanceState: receiptIssuanceState(data),
    });
  });
}

export const onChurchProfileChanged = onDocumentWritten({ region: FIRESTORE_REGION, document: 'churches/{churchId}', retry: true },
  (event) => syncPublicProfile(event.params.churchId));

// Older parishes acquire a projection on first use, without editing the parish.
export const initializePublicChurchProfile = onCall(appCheckCallableOptions, async (request) => {
  assertNonAnonymousUser(request);
  const { churchId } = callableDataRecord(request.data);
  if (typeof churchId !== 'string' || !churchId || churchId.length > 128 || churchId.includes('/') || ['.', '..'].includes(churchId)) {
    throw new HttpsError('invalid-argument', 'Invalid church ID.');
  }
  await checkRateLimit(request.auth!.uid, 'initializePublicChurchProfile', 100);
  await syncPublicProfile(churchId);
  return { success: true };
});
