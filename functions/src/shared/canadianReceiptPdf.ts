import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { PDF, P12Signer } from '@libpdf/core';
import { fromBER } from 'asn1js';
import { Certificate, ContentInfo, SignedData } from 'pkijs';

export type CanadianReceiptSignerBinding = {
  churchId: string;
  organizationName: string;
  organizationTaxId: string;
  authorizedSignerName: string;
  certificateSha256: string;
};
export type CanadianReceiptSigner = {
  binding: CanadianReceiptSignerBinding;
  signer: P12Signer;
};
const fail = (): never => { throw new Error('Canadian receipt signing verification failed.'); };

export function certificateFingerprint(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export async function createCanadianReceiptSigner(
  p12: Uint8Array,
  passphrase: string,
  binding: CanadianReceiptSignerBinding,
  now = new Date()
): Promise<CanadianReceiptSigner> {
  try {
    if (!p12.length || p12.length > 48_000 || !/^[a-f0-9]{64}$/.test(binding.certificateSha256)) fail();
    const signer = await P12Signer.create(p12, passphrase);
    const cert = new X509Certificate(signer.certificate);
    if (certificateFingerprint(cert.raw) !== binding.certificateSha256
      || now.getTime() < Date.parse(cert.validFrom) || now.getTime() > Date.parse(cert.validTo)
      || cert.toLegacyObject().subject.CN !== binding.authorizedSignerName
      || (cert.publicKey.asymmetricKeyType === 'rsa' && (cert.publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048)
      || (cert.publicKey.asymmetricKeyType === 'ec' && !['prime256v1', 'secp384r1', 'secp521r1'].includes(cert.publicKey.asymmetricKeyDetails?.namedCurve ?? ''))
      || !['rsa', 'ec'].includes(cert.publicKey.asymmetricKeyType ?? '')) fail();
    return { binding, signer };
  } catch { return fail(); }
}

function signedParts(bytes: Buffer) {
  const text = bytes.toString('latin1');
  const matches = [...text.matchAll(/\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g)];
  if (matches.length !== 1) return fail();
  const [start, firstLength, secondStart, secondLength] = matches[0].slice(1).map(Number);
  const end = secondStart + secondLength;
  if (![start, firstLength, secondStart, secondLength, end].every(Number.isSafeInteger)
    || start !== 0 || firstLength < 1 || secondStart <= firstLength || secondLength <= 0 || end > bytes.length) return fail();
  const excluded = text.slice(firstLength, secondStart);
  if (!/^<[a-fA-F0-9]+>$/.test(excluded) || excluded.length % 2 !== 0
    || !text.slice(0, firstLength).trimEnd().endsWith('/Contents')
    || !text.slice(0, end).trimEnd().endsWith('%%EOF')) return fail();
  return {
    end,
    signature: Buffer.from(excluded.slice(1, -1), 'hex'),
    signedData: Buffer.concat([bytes.subarray(0, firstLength), bytes.subarray(secondStart, end)]),
  };
}

/** Verify exactly the retained bytes; any appended content is rejected. No certificate trust is inferred. */
export async function verifyCanadianReceiptPdf(bytes: Buffer, certificateSha256: string): Promise<void> {
  try {
    const parts = signedParts(bytes);
    if (parts.end !== bytes.length) fail();
    const parsed = fromBER(parts.signature);
    if (parsed.offset < 1 || parts.signature.subarray(parsed.offset).some((byte) => byte !== 0)) fail();
    const info = new ContentInfo({ schema: parsed.result });
    const cms = new SignedData({ schema: info.content });
    if (cms.signerInfos.length !== 1) fail();
    const certs = (cms.certificates ?? []).filter((cert): cert is Certificate => cert instanceof Certificate);
    const cert = certs.find((candidate) => certificateFingerprint(new Uint8Array(candidate.toSchema().toBER(false))) === certificateSha256);
    if (!cert || !(await cms.verify({ signer: 0, data: parts.signedData, checkChain: false }))) fail();
    // The CMS signer must be the pinned certificate, not another included chain certificate.
    const verified = await cms.verify({ signer: 0, data: parts.signedData, checkChain: false, extendedMode: true });
    if (!verified.signerCertificate || certificateFingerprint(new Uint8Array(verified.signerCertificate.toSchema().toBER(false))) !== certificateSha256) fail();
    const pdf = await PDF.load(bytes);
    const permission = pdf.getPermissions();
    if (!pdf.isEncrypted || !pdf.isAuthenticated || !permission
      || !permission.print || !permission.printHighQuality || !permission.accessibility
      || permission.modify || permission.copy || permission.annotate || permission.fillForms || permission.assemble
      || pdf.getForm()?.getSignatureFields().filter((field) => field.isSigned()).length !== 1) fail();
    // AES-256 security dictionary must be present in this exact signed revision.
    if (!/\/CFM\s*\/AESV3\b/.test(bytes.toString('latin1'))) fail();
  } catch { fail(); }
}

export async function encryptAndSignCanadianReceiptPdf(
  bytes: Uint8Array,
  prepared: CanadianReceiptSigner,
  location: string
): Promise<Buffer> {
  try {
    const pdf = await PDF.load(bytes);
    if (pdf.isEncrypted || (pdf.getForm()?.getSignatureFields().length ?? 0) > 0) fail();
    const ownerPassword = randomBytes(32).toString('base64url');
    pdf.setProtection({
      algorithm: 'AES-256', ownerPassword,
      permissions: { print: true, printHighQuality: true, accessibility: true, copy: false, modify: false, annotate: false, fillForms: false, assemble: false },
    });
    const protectedPdf = await PDF.load(await pdf.save(), { credentials: ownerPassword });
    const signed = await protectedPdf.sign({ signer: prepared.signer, level: 'B-B', reason: 'Official donation receipt for income tax purposes', location });
    if (signed.warnings.length) fail();
    const raw = Buffer.from(signed.bytes);
    // LibPDF 0.5.1 appends an unsigned serialization revision after signing encrypted PDFs.
    // Retain only its complete signed revision; never retain or deliver the unsigned tail.
    const signedRevision = Buffer.from(raw.subarray(0, signedParts(raw).end));
    await verifyCanadianReceiptPdf(signedRevision, prepared.binding.certificateSha256);
    return signedRevision;
  } catch { return fail(); }
}
