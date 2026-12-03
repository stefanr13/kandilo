import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
const state = vi.hoisted(() => ({ save: vi.fn(), download: vi.fn(), getMetadata: vi.fn() }));
vi.mock('../../functions/src/shared/emulatorTest', () => ({ isFunctionsEmulatorTestMode: () => false }));
import { retainTaxReceiptPdfAttachment, taxReceiptPdfSha256 } from '../../functions/src/shared/taxReceiptRetention';
const receipt = { churchId: 'church-1', receiptYear: 2026, receiptNumber: 'SYN-2026-1', jurisdiction: 'US' };
const first = Buffer.from('%PDF-canonical-first-generated-copy');
const second = Buffer.from('%PDF-concurrent-second-generated-copy');
const requireFunctions = createRequire(resolve('functions/package.json'));
const { initializeApp, deleteApp } = requireFunctions('firebase-admin/app');
const { getStorage } = requireFunctions('firebase-admin/storage');
let app: ReturnType<typeof initializeApp>;
beforeAll(() => { app = initializeApp({ projectId: 'demo-kandilo' }); vi.spyOn(getStorage(app), 'bucket').mockImplementation(() => ({ file: () => state })); });
afterAll(async () => { vi.restoreAllMocks(); await deleteApp(app); });
beforeEach(() => { state.save.mockReset(); state.download.mockReset(); state.getMetadata.mockReset(); });
describe('immutable official receipt storage', () => {
  it('uses create-only storage and returns the canonical copy after a concurrent generation wins', async () => {
    state.save.mockRejectedValue({ code: 412 });
    state.download.mockResolvedValue([first]);
    state.getMetadata.mockResolvedValue([{ size: first.length, metadata: { receiptId: 'receipt-1', churchId: 'church-1', pdfSha256: taxReceiptPdfSha256(first), retentionPurpose: 'official_tax_receipt_copy' } }]);
    const update = vi.fn().mockResolvedValue(undefined);
    const retained = await retainTaxReceiptPdfAttachment({ update } as never, 'receipt-1', receipt, { filename: 'receipt.pdf', contentType: 'application/pdf', content: second.toString('base64') });
    expect(state.save.mock.calls[0][1]).toMatchObject({ preconditionOpts: { ifGenerationMatch: 0 } });
    expect(retained.attachment.content).toBe(first.toString('base64'));
    expect(retained.sha256).toBe(taxReceiptPdfSha256(first));
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ pdfSha256: taxReceiptPdfSha256(first), pdfByteLength: first.length }));
  });
  it('fails closed on a conflicting object with incorrect identity or checksum', async () => {
    state.save.mockRejectedValue({ code: 412 }); state.download.mockResolvedValue([first]);
    state.getMetadata.mockResolvedValue([{ size: first.length, metadata: { receiptId: 'another-receipt', churchId: 'church-1', pdfSha256: taxReceiptPdfSha256(first), retentionPurpose: 'official_tax_receipt_copy' } }]);
    const update = vi.fn();
    await expect(retainTaxReceiptPdfAttachment({ update } as never, 'receipt-1', receipt, { filename: 'receipt.pdf', contentType: 'application/pdf', content: second.toString('base64') })).rejects.toThrow('Existing tax receipt PDF copy could not be verified');
    expect(update).not.toHaveBeenCalled();
  });
});
