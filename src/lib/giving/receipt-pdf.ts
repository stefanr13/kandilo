type ReceiptPdf = { filename: string; content: string; contentType: 'application/pdf' };

export async function openReceiptPdf(load: () => Promise<ReceiptPdf>, mode: 'download' | 'print') {
  // Reserve the viewer during the click, before the server validates the receipt.
  const viewer = mode === 'print' && navigator.pdfViewerEnabled !== false ? window.open('about:blank', '_blank') : null;
  if (viewer) viewer.opener = null;
  try {
    const pdf = await load();
    if (viewer?.closed) return;
    const bytes = Uint8Array.from(atob(pdf.content), (char) => char.charCodeAt(0));
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    try {
      if (viewer) {
        viewer.location.replace(url);
      } else {
        const link = document.createElement('a');
        link.href = url;
        link.download = pdf.filename || 'tax-receipt.pdf';
        document.body.appendChild(link);
        link.click();
        link.remove();
      }
    } finally {
      // Navigation and downloads can consume the blob after the click returns.
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }
  } catch (error) {
    viewer?.close();
    throw error;
  }
}
