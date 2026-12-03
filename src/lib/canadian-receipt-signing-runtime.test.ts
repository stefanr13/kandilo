import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ config: undefined as Record<string, unknown> | undefined, read: vi.fn(), create: vi.fn() }));
vi.mock('../../functions/src/shared/firebase', () => ({ db: { collection: () => ({ doc: () => ({ get: async () => { state.read(); return { data: () => state.config }; } }) }) } }));
vi.mock('../../functions/src/shared/canadianReceiptPdf', () => ({ createCanadianReceiptSigner: state.create }));
import { assertCanadianAnnualReceiptDoesNotDuplicateGifts, loadCanadianReceiptSigner } from '../../functions/src/shared/canadianReceiptSigning';
const requireFunctions = createRequire(resolve('functions/package.json'));
const { initializeApp, deleteApp } = requireFunctions('firebase-admin/app');
let app: ReturnType<typeof initializeApp>;
const getToken = vi.fn(async () => ({ access_token: 'synthetic-token', expires_in: 300 }));
const fetchMock = vi.fn();
const identity = { jurisdiction: 'CA', organizationName: 'Synthetic Parish', taxId: '123456789RR0001', authorizedSignerName: 'Synthetic Signer' };
const churchId = 'synthetic-ca-parish';
const hash = createHash('sha256').update(churchId).digest('hex').slice(0, 32);
const config = { churchId, enabled: true, organizationName: identity.organizationName, organizationTaxId: identity.taxId,
  authorizedSignerName: identity.authorizedSignerName, certificateSha256: 'a'.repeat(64),
  secretVersion: `projects/demo-kandilo/secrets/kandilo-ca-receipt-${hash}/versions/2` };
beforeAll(() => { app = initializeApp({ projectId: 'demo-kandilo', credential: { getAccessToken: getToken } }); });
afterAll(async () => { await deleteApp(app); vi.unstubAllGlobals(); });
beforeEach(() => {
  vi.clearAllMocks(); state.config = { ...config }; state.create.mockResolvedValue({ binding: config });
  vi.stubGlobal('fetch', fetchMock); fetchMock.mockResolvedValue({ ok: true, json: async () => ({ payload: { data: Buffer.from(JSON.stringify({ churchId,
    certificateSha256: config.certificateSha256, p12Base64: Buffer.from('synthetic-p12').toString('base64'), passphrase: 'synthetic' })).toString('base64') } }) });
});

describe('Canadian receipt signer access boundary', () => {
  it('blocks Canadian annual duplication of individual receipts while allowing unreceipted gifts and U.S. acknowledgments', () => {
    expect(() => assertCanadianAnnualReceiptDoesNotDuplicateGifts('CA', true)).toThrow('Keep the individual receipts');
    expect(() => assertCanadianAnnualReceiptDoesNotDuplicateGifts('CA', false)).not.toThrow();
    expect(() => assertCanadianAnnualReceiptDoesNotDuplicateGifts('US', true)).not.toThrow();
  });
  it('does not read private signing configuration or credentials for U.S. receipts', async () => {
    expect(await loadCanadianReceiptSigner(churchId, { jurisdiction: 'US' })).toBeNull();
    expect(state.read).not.toHaveBeenCalled(); expect(getToken).not.toHaveBeenCalled(); expect(fetchMock).not.toHaveBeenCalled();
  });
  it('loads only the pinned same-project secret version after matching the parish legal identity', async () => {
    await loadCanadianReceiptSigner(churchId, identity);
    expect(fetchMock.mock.calls[0][0]).toBe(`https://secretmanager.googleapis.com/v1/${config.secretVersion}:access`);
    expect(state.create).toHaveBeenCalledWith(Buffer.from('synthetic-p12'), 'synthetic', expect.objectContaining({ churchId, certificateSha256: config.certificateSha256 }));
  });
  it('rejects absent, disabled, cross-parish, cross-project, mutable-version, and changed legal bindings before credentials', async () => {
    for (const invalid of [undefined, { ...config, enabled: false }, { ...config, churchId: 'another-parish' },
      { ...config, organizationTaxId: '999999999RR0001' }, { ...config, authorizedSignerName: 'Another Signer' },
      { ...config, secretVersion: config.secretVersion.replace('demo-kandilo', 'other-project') },
      { ...config, secretVersion: config.secretVersion.replace('/versions/2', '/versions/latest') }]) {
      state.config = invalid;
      await expect(loadCanadianReceiptSigner(churchId, identity)).rejects.toMatchObject({ code: 'failed-precondition', details: { errorCode: 'tax_receipt_signing_setup_required' } });
    }
    expect(getToken).not.toHaveBeenCalled(); expect(fetchMock).not.toHaveBeenCalled();
  });
  it('sanitizes provider and certificate failures without returning their sensitive payload', async () => {
    fetchMock.mockRejectedValueOnce(new Error('secret private diagnostic'));
    await expect(loadCanadianReceiptSigner(churchId, identity)).rejects.not.toThrow('secret private diagnostic');
    state.create.mockRejectedValueOnce(new Error('private key diagnostic'));
    await expect(loadCanadianReceiptSigner(churchId, identity)).rejects.toMatchObject({ code: 'failed-precondition', details: { errorCode: 'tax_receipt_signing_setup_required' } });
  });
});
