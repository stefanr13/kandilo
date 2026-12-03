#!/usr/bin/env node
import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const expectedProject = 'kandilo-2f7a9';
const usage = `Usage:
  npm run configure:canada-receipt-signing
  npm run configure:canada-receipt-signing -- --set --church-id CHURCH_ID --p12-file /private/path/signer.p12 --confirm-project ${expectedProject}

Set CANADA_RECEIPT_P12_PASSPHRASE privately in your terminal, never as a command-line argument.
Requires Google Application Default Credentials with Secret Manager and Firestore access.
Default mode prints this plan without reading credentials or contacting services.`;

export function parseArgs(args) {
  const parsed = { set: false, churchId: '', p12File: '', confirmProject: '' };
  const options = new Map([['--church-id', 'churchId'], ['--p12-file', 'p12File'], ['--confirm-project', 'confirmProject']]);
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const name = args[i];
    if (seen.has(name)) throw new Error('Duplicate argument.');
    seen.add(name);
    if (name === '--set') { parsed.set = true; continue; }
    if (name === '--help' || name === '-h') return { ...parsed, set: false, help: true };
    const key = options.get(name);
    if (!key || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('Unknown argument or missing option value.');
    parsed[key] = args[++i];
  }
  if (parsed.set && (parsed.confirmProject !== expectedProject || !/^[A-Za-z0-9_-]{1,128}$/.test(parsed.churchId) || !parsed.p12File)) {
    throw new Error('Setting a certificate requires the exact production project, church ID, and a private PKCS12 file.');
  }
  return parsed;
}

export function signingSecretName(churchId) {
  return `kandilo-ca-receipt-${createHash('sha256').update(churchId).digest('hex').slice(0, 32)}`;
}

export async function main(args = process.argv.slice(2)) {
  const options = parseArgs(args);
  if (!options.set) { console.log(usage); return; }
  if (JSON.parse(readFileSync(resolve('.firebaserc'), 'utf8'))?.projects?.default !== expectedProject) {
    throw new Error('Firebase project configuration does not match the authorized production project.');
  }
  const passphrase = process.env.CANADA_RECEIPT_P12_PASSPHRASE;
  if (!passphrase || passphrase.length < 8) throw new Error('Set a private PKCS12 passphrase of at least eight characters.');
  const requireFunctions = createRequire(resolve('functions/package.json'));
  const { initializeApp, applicationDefault } = requireFunctions('firebase-admin/app');
  const { getFirestore, FieldValue } = requireFunctions('firebase-admin/firestore');
  const { P12Signer } = requireFunctions('@libpdf/core');
  const { certificateFingerprint, createCanadianReceiptSigner } = requireFunctions('./lib/shared/canadianReceiptPdf.js');
  const app = initializeApp({ projectId: expectedProject, credential: applicationDefault() }, 'canada-receipt-setup');
  const db = getFirestore(app);
  const churchRef = db.collection('churches').doc(options.churchId);
  const church = await churchRef.get();
  const settings = church.data()?.taxReceiptSettings;
  if (!church.exists || church.data()?.country !== 'CA' || settings?.jurisdiction !== 'CA'
    || !settings.organizationName || !settings.organizationAddress || !/^[0-9]{9}RR[0-9]{4}$/.test(settings.taxId ?? '')
    || !settings.authorizedSignerName || !settings.receiptIssueLocation) {
    throw new Error('Save complete Canadian legal receipt details and authorized signer name on the parish first.');
  }
  const p12 = readFileSync(resolve(options.p12File));
  if (!p12.length || p12.length > 48_000) throw new Error('PKCS12 file must be nonempty and at most 48 KB.');
  let signer;
  try { signer = await P12Signer.create(p12, passphrase); } catch { throw new Error('Could not unlock the supplied PKCS12 certificate.'); }
  const certificate = new X509Certificate(signer.certificate);
  if (certificate.issuer === certificate.subject) throw new Error('Production receipt signing requires an externally issued certificate, not a self-signed certificate.');
  const binding = {
    churchId: options.churchId, organizationName: settings.organizationName,
    organizationTaxId: settings.taxId, authorizedSignerName: settings.authorizedSignerName,
    certificateSha256: certificateFingerprint(signer.certificate),
  };
  await createCanadianReceiptSigner(p12, passphrase, binding);
  const secret = JSON.stringify({ churchId: options.churchId, certificateSha256: binding.certificateSha256, p12Base64: p12.toString('base64'), passphrase });
  if (Buffer.byteLength(secret) > 65_536) throw new Error('Encoded certificate exceeds Secret Manager value size.');
  const token = (await app.options.credential.getAccessToken()).access_token;
  const secretId = signingSecretName(options.churchId);
  const base = `https://secretmanager.googleapis.com/v1/projects/${expectedProject}/secrets`;
  const request = async (url, body, allowConflict = false) => {
    const response = await fetch(url, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
    if (allowConflict && response.status === 409) return null;
    if (!response.ok) throw new Error(`Secret Manager request failed (HTTP ${response.status}); no secret details were logged.`);
    return response.json();
  };
  await request(`${base}?secretId=${secretId}`, { replication: { userManaged: { replicas: [{ location: 'northamerica-northeast2' }] } } }, true);
  const version = await request(`${base}/${secretId}:addVersion`, { payload: { data: Buffer.from(secret).toString('base64') } });
  if (!new RegExp(`^projects/(?:${expectedProject}|[0-9]+)/secrets/${secretId}/versions/[1-9][0-9]*$`).test(version?.name ?? '')) {
    throw new Error('Secret Manager returned an unexpected version; signing was not authorized.');
  }
  const versionNumber = version.name.split('/').at(-1);
  await db.runTransaction(async (tx) => {
    const current = await tx.get(churchRef);
    if (!current.updateTime?.isEqual(church.updateTime)) throw new Error('Parish settings changed during setup; rerun after reviewing the latest legal details.');
    tx.set(db.collection('churchReceiptSigningSettings').doc(options.churchId), {
      ...binding, enabled: true, secretVersion: `projects/${expectedProject}/secrets/${secretId}/versions/${versionNumber}`,
      authorizedAt: FieldValue.serverTimestamp(),
    });
  });
  console.log('Canadian signing certificate provisioned and pinned to the reviewed parish legal identity.');
  console.log(`Grant the deployed Functions service account roles/secretmanager.secretAccessor on ${secretId} only. Then enable Canadian receipts in Mission Control and run a signed-receipt smoke test.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { await main(); } catch (error) {
    console.error(error instanceof Error && !('code' in error) ? error.message : 'Canadian signing setup failed. No secret contents were logged.');
    process.exitCode = 1;
  }
}
