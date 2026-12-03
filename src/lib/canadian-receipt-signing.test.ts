import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { X509Certificate } from 'node:crypto';
import { PDF } from '../../functions/node_modules/@libpdf/core';
import {
  certificateFingerprint, createCanadianReceiptSigner, verifyCanadianReceiptPdf,
  type CanadianReceiptSigner,
} from '../../functions/src/shared/canadianReceiptPdf';
import { renderTaxReceiptPdfAttachment, type TaxReceiptPdfInput } from '../../functions/src/shared/taxReceiptPdf';

let directory: string;
let p12: Buffer;
let signer: CanadianReceiptSigner;
const receipt: TaxReceiptPdfInput = {
  receiptId: 'synthetic-ca-receipt', jurisdiction: 'CA', donorName: 'Synthetic Donor',
  donorAddress: '123 Example Street, Edmonton AB T5J 0N3', churchName: 'Synthetic Parish',
  organizationName: 'Synthetic Parish', organizationAddress: '456 Example Street, Edmonton AB T5J 0N3',
  taxId: '123456789RR0001', formattedAmount: 'CA$25.00', eligibleAmount: 'CA$25.00',
  purpose: 'General Fund', receivedDateLabel: 'October 1, 2026', issuedDateLabel: 'October 2, 2026',
  receiptNumber: 'SYN-2026-000001', goodsServicesStatement: 'No advantage was provided. Advantage amount: CAD $0.00.',
  receiptIssueLocation: 'Edmonton, Alberta', authorizedSignerName: 'Synthetic Authorized Signer',
  authorizedSignerTitle: 'Treasurer', secureElectronicSignatureConfigured: true, receiptCopiesRetentionConfirmed: true,
};

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'kandilo-ca-crypto-test-'));
  // Isolated synthetic fixture only; no production certificate is generated or configured.
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(directory, 'key.pem'),
    '-out', join(directory, 'cert.pem'), '-subj', '/CN=Synthetic Authorized Signer', '-days', '2'], { stdio: 'ignore' });
  execFileSync('openssl', ['pkcs12', '-export', '-out', join(directory, 'signer.p12'), '-inkey', join(directory, 'key.pem'),
    '-in', join(directory, 'cert.pem'), '-passout', 'pass:test-fixture-only'], { stdio: 'ignore' });
  p12 = readFileSync(join(directory, 'signer.p12'));
  signer = await createCanadianReceiptSigner(p12, 'test-fixture-only', {
    churchId: 'synthetic-ca-parish', organizationName: receipt.organizationName,
    organizationTaxId: receipt.taxId!, authorizedSignerName: receipt.authorizedSignerName!,
    certificateSha256: certificateFingerprint(new X509Certificate(readFileSync(join(directory, 'cert.pem'))).raw),
  });
});
afterAll(() => { if (directory) rmSync(directory, { recursive: true, force: true }); });

describe('Canadian official receipt encryption and signatures', () => {
  it('produces a printable AES-256 PDF with a verified signature over the entire retained revision', async () => {
    const attachment = await renderTaxReceiptPdfAttachment(receipt, signer);
    const bytes = Buffer.from(attachment.content, 'base64');
    await expect(verifyCanadianReceiptPdf(bytes, signer.binding.certificateSha256)).resolves.toBeUndefined();
    const range = bytes.toString('latin1').match(/\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/)!.slice(1).map(Number);
    writeFileSync(join(directory, 'signature.der'), Buffer.from(bytes.subarray(range[1] + 1, range[2] - 1).toString('ascii'), 'hex'));
    writeFileSync(join(directory, 'signed-content.bin'), Buffer.concat([bytes.subarray(0, range[1]), bytes.subarray(range[2])]));
    // A separate implementation verifies CMS integrity; pinned signer identity is checked above.
    execFileSync('openssl', ['cms', '-verify', '-binary', '-inform', 'DER', '-in', join(directory, 'signature.der'),
      '-content', join(directory, 'signed-content.bin'), '-noverify', '-out', join(directory, 'verified-content.bin')], { stdio: 'ignore' });
    const pdf = await PDF.load(bytes);
    expect(pdf.isEncrypted).toBe(true);
    expect(pdf.getPermissions()).toMatchObject({ print: true, modify: false, copy: false, fillForms: false, annotate: false, assemble: false });
    expect(attachment.signingCertificateSha256).toBe(signer.binding.certificateSha256);
    const text = await pdf.extractText();
    expect(JSON.stringify(text)).toContain('OFFICIAL DONATION RECEIPT FOR INCOME TAX PURPOSES');
    expect(JSON.stringify(text)).toContain('123456789RR0001');
    expect(JSON.stringify(text)).toContain('Synthetic Authorized Signer');
    expect(JSON.stringify(text)).not.toContain('STAGING');
    await expect(verifyCanadianReceiptPdf(Buffer.concat([bytes, Buffer.from('\n% unsigned change')]), signer.binding.certificateSha256)).rejects.toThrow('verification failed');
    const changed = Buffer.from(bytes); changed[12] ^= 1;
    await expect(verifyCanadianReceiptPdf(changed, signer.binding.certificateSha256)).rejects.toThrow('verification failed');
    await expect(verifyCanadianReceiptPdf(bytes, '0'.repeat(64))).rejects.toThrow('verification failed');
  });

  it('signs itemized annual and corrected receipts with the same integrity constraints', async () => {
    const attachment = await renderTaxReceiptPdfAttachment({ ...receipt,
      contributionCount: 2, coveredPeriodLabel: '2025', receivedDateLabel: '2025',
      correctionLabel: 'Corrected receipt', correctionNote: 'Replaces prior receipt SYN-2025-000001.',
      contributions: [{ dateLabel: 'May 1, 2025', purpose: 'General Fund', amount: 'CA$15.00', eligibleAmount: 'CA$15.00' },
        { dateLabel: 'June 1, 2025', purpose: 'General Fund', amount: 'CA$10.00', eligibleAmount: 'CA$10.00' }],
    }, signer);
    await expect(verifyCanadianReceiptPdf(Buffer.from(attachment.content, 'base64'), signer.binding.certificateSha256)).resolves.toBeUndefined();
    const text = JSON.stringify(await (await PDF.load(Buffer.from(attachment.content, 'base64'))).extractText());
    expect(text).toContain('Corrected receipt');
    expect(text).toContain('SYN-2025-000001');
  });

  it('rejects missing, wrong-parish, expired, incorrect-password, or mismatched signer credentials', async () => {
    await expect(renderTaxReceiptPdfAttachment(receipt)).rejects.toThrow('authorized signing certificate');
    await expect(renderTaxReceiptPdfAttachment({ ...receipt, organizationName: 'Another Parish' }, signer)).rejects.toThrow('authorized signing certificate');
    await expect(createCanadianReceiptSigner(p12, 'wrong', signer.binding)).rejects.toThrow('verification failed');
    await expect(createCanadianReceiptSigner(p12, 'test-fixture-only', { ...signer.binding, certificateSha256: '0'.repeat(64) })).rejects.toThrow('verification failed');
    await expect(createCanadianReceiptSigner(p12, 'test-fixture-only', { ...signer.binding, authorizedSignerName: 'Another Signer' })).rejects.toThrow('verification failed');
    await expect(createCanadianReceiptSigner(p12, 'test-fixture-only', signer.binding, new Date('2100-01-01'))).rejects.toThrow('verification failed');
  });
});
