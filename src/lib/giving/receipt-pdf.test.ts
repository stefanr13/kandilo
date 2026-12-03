import { afterEach, expect, it, vi } from 'vitest';
import { openReceiptPdf } from './receipt-pdf';

const pdf = { filename: 'receipt.pdf', content: btoa('%PDF-example'), contentType: 'application/pdf' as const };

function browser(viewerAllowed = true) {
  const viewer = { location: { replace: vi.fn() }, close: vi.fn(), closed: false, opener: {} };
  const link = { click: vi.fn(), remove: vi.fn(), download: '', href: '' };
  const open = vi.fn(() => viewerAllowed ? viewer : null);
  const createObjectURL = vi.fn((_blob: Blob) => 'blob:receipt');
  vi.stubGlobal('navigator', { pdfViewerEnabled: true });
  vi.stubGlobal('window', { open, setTimeout: vi.fn() });
  vi.stubGlobal('document', { createElement: () => link, body: { appendChild: vi.fn() } });
  vi.stubGlobal('URL', { createObjectURL, revokeObjectURL: vi.fn() });
  return { viewer, link, open, createObjectURL };
}

afterEach(() => vi.unstubAllGlobals());

it('opens the printable PDF using only the bytes returned by the receipt callable', async () => {
  const { viewer, open, createObjectURL } = browser();
  await openReceiptPdf(async () => {
    expect(open).toHaveBeenCalledOnce();
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(viewer.opener).toBeNull();
    return pdf;
  }, 'print');
  expect(viewer.location.replace).toHaveBeenCalledWith('blob:receipt');
  expect(await createObjectURL.mock.calls[0][0].text()).toBe('%PDF-example');
});

it('closes the blank print viewer when the server refuses the receipt', async () => {
  const { viewer, link, createObjectURL } = browser();
  await expect(openReceiptPdf(async () => { throw new Error('payment review'); }, 'print')).rejects.toThrow('payment review');
  expect(viewer.close).toHaveBeenCalledOnce();
  expect(createObjectURL).not.toHaveBeenCalled();
  expect(link.click).not.toHaveBeenCalled();
});

it.each(['print', 'download'] as const)('downloads the validated PDF when %s has no separate viewer', async (mode) => {
  const { link, open } = browser(false);
  await openReceiptPdf(async () => pdf, mode);
  expect(open).toHaveBeenCalledTimes(mode === 'print' ? 1 : 0);
  expect(link.download).toBe('receipt.pdf');
  expect(link.click).toHaveBeenCalledOnce();
});
