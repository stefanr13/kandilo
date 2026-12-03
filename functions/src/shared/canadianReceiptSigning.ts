import { applicationDefault, getApp } from 'firebase-admin/app';
import { HttpsError } from 'firebase-functions/v2/https';
import { db } from './firebase';
import { createCanadianReceiptSigner, type CanadianReceiptSigner } from './canadianReceiptPdf';

export const CANADIAN_SIGNING_SETTINGS_COLLECTION = 'churchReceiptSigningSettings';
export const CANADIAN_SIGNING_SETUP_CODE = 'tax_receipt_signing_setup_required';
export const CANADIAN_SIGNING_SETUP_MESSAGE = 'Canadian receipts require an authorized parish signing certificate in Secret Manager, current CRA receipt details, and retained receipt copies.';

type ReceiptLegalIdentity = {
  jurisdiction?: unknown;
  organizationName?: unknown;
  taxId?: unknown;
  organizationTaxId?: unknown;
  authorizedSignerName?: unknown;
};

function setupError(): HttpsError {
  return new HttpsError('failed-precondition', CANADIAN_SIGNING_SETUP_MESSAGE, { errorCode: CANADIAN_SIGNING_SETUP_CODE });
}

export function assertCanadianAnnualReceiptDoesNotDuplicateGifts(jurisdiction: string, includesPreviouslyReceipted: boolean): void {
  if (jurisdiction === 'CA' && includesPreviouslyReceipted) {
    throw new HttpsError('failed-precondition',
      'An official Canadian annual receipt cannot include gifts already covered by individual official receipts. Keep the individual receipts; this annual consolidation would duplicate them.',
      { errorCode: 'tax_receipt_canada_duplicate_receipts' });
  }
}

/** Credentials are read only for Canadian issuance; US deployments need no Canadian secret. */
export async function loadCanadianReceiptSigner(churchId: string, identity: ReceiptLegalIdentity): Promise<CanadianReceiptSigner | null> {
  if (identity.jurisdiction !== 'CA') return null;
  try {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(churchId)) throw setupError();
    const config = (await db.collection(CANADIAN_SIGNING_SETTINGS_COLLECTION).doc(churchId).get()).data();
    const projectId = getApp().options.projectId || process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT;
    const secretVersion = typeof config?.secretVersion === 'string' ? config.secretVersion : '';
    if (!projectId || !secretVersion.startsWith(`projects/${projectId}/secrets/kandilo-ca-receipt-`)
      || !/^projects\/[a-z0-9-]+\/secrets\/kandilo-ca-receipt-[a-f0-9]{32}\/versions\/[1-9][0-9]*$/.test(secretVersion)
      || config?.enabled !== true || config.churchId !== churchId
      || config.organizationName !== identity.organizationName
      || config.organizationTaxId !== (identity.taxId ?? identity.organizationTaxId)
      || config.authorizedSignerName !== identity.authorizedSignerName) throw setupError();
    const credential = getApp().options.credential ?? applicationDefault();
    const accessToken = await credential.getAccessToken();
    const response = await fetch(`https://secretmanager.googleapis.com/v1/${secretVersion}:access`, {
      headers: { Authorization: `Bearer ${accessToken.access_token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw setupError();
    const result = await response.json() as { payload?: { data?: string } };
    if (typeof result.payload?.data !== 'string' || result.payload.data.length > 90_000) throw setupError();
    const secret = JSON.parse(Buffer.from(result.payload.data, 'base64').toString('utf8')) as Record<string, unknown>;
    if (secret.churchId !== churchId || secret.certificateSha256 !== config.certificateSha256
      || typeof secret.p12Base64 !== 'string' || typeof secret.passphrase !== 'string') throw setupError();
    return await createCanadianReceiptSigner(Buffer.from(secret.p12Base64, 'base64'), secret.passphrase, {
      churchId, organizationName: config.organizationName, organizationTaxId: config.organizationTaxId,
      authorizedSignerName: config.authorizedSignerName, certificateSha256: config.certificateSha256,
    });
  } catch { throw setupError(); }
}
