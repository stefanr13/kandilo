import { callFunction } from '../api/client';

export async function uploadEventGraphic(churchId: string, eventId: string, file: File, kind: 'banner' | 'logo'): Promise<string> {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size === 0 || file.size > 10 * 1024 * 1024) {
    throw new Error('Choose a JPG, PNG, or WebP image smaller than 10 MB.');
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode().catch(() => { throw new Error('This image could not be opened. Please choose another file.'); });
    if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth > 12000 || image.naturalHeight > 12000) {
      throw new Error('Choose an image no larger than 12,000 pixels on either side.');
    }
    const max = kind === 'banner' ? 2400 : 800;
    const scale = Math.min(1, max / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Image processing is unavailable in this browser. Use an image URL instead.');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((value) => value ? resolve(value) : reject(new Error('Image could not be resized.')), 'image/webp', 0.88));
    if (!['image/webp', 'image/png'].includes(blob.type) || blob.size >= 5 * 1024 * 1024) throw new Error('The resized image is too large. Choose a smaller image.');
    const content = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = () => reject(new Error('Could not read the resized image.'));
      reader.readAsDataURL(blob);
    });
    const result = await callFunction<Record<string, string>, { url: string }>('uploadParishAsset', {
      churchId, parentId: eventId, kind: 'eventGraphic', contentType: blob.type, content,
    });
    return result.url;
  } finally { URL.revokeObjectURL(url); }
}
