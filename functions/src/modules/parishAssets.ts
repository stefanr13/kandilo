import { randomUUID } from 'node:crypto';
import { getStorage } from 'firebase-admin/storage';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { db } from '../shared/firebase';
import { appCheckCallableOptions, assertActiveChurchRole, assertFreshAppCheck, assertVerifiedNonAnonymousUser, checkRateLimit, replayProtectedCallableOptions } from '../shared/security';
import { callableDataRecord } from '../shared/validation';

function documentId(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 128 || value.includes('/') || value === '.' || value === '..') {
    throw new HttpsError('invalid-argument', 'Invalid parish or parent document ID.');
  }
  return value;
}

async function assetTarget(data: Record<string, unknown>, uid: string, writing: boolean) {
  const churchId = documentId(data.churchId);
  const parentId = documentId(data.parentId);
  const graphic = data.kind === 'eventGraphic';
  if (!graphic && data.kind !== 'postAttachment') throw new HttpsError('invalid-argument', 'Invalid asset kind.');
  const member = await assertActiveChurchRole(churchId, uid, writing || graphic
    ? ['admin', 'priest'] : ['member', 'admin', 'priest', 'treasurer'], 'You do not have access to this parish file.');
  const parent = graphic ? db.collection('eventPortals').doc(parentId) : db.doc(`churches/${churchId}/posts/${parentId}`);
  const record = (await parent.get()).data();
  if (!record || (graphic && record.churchId !== churchId)) throw new HttpsError('not-found', 'Parent document not found.');
  if (graphic && writing && record.status === 'archived') throw new HttpsError('failed-precondition', 'This event is archived.');
  if (!graphic && record.status !== 'published' && member.role !== 'priest' && member.role !== 'admin') {
    throw new HttpsError('permission-denied', 'You do not have access to this attachment.');
  }
  return { graphic, parentId, churchId, prefix: `churches/${churchId}/${graphic ? 'event-graphics' : 'posts'}/${parentId}/`,
    sizeLimit: (graphic ? 5 : 10) * 1024 * 1024 };
}

function fileName(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(value)) {
    throw new HttpsError('invalid-argument', 'Invalid file name.');
  }
  return value;
}

function matchesContentType(bytes: Buffer, type: string): boolean {
  switch (type) {
    case 'image/png': return bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    case 'image/webp': return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
    case 'image/jpeg': return bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
    case 'application/pdf': return bytes.toString('ascii', 0, 5) === '%PDF-';
    default: return false;
  }
}

export const uploadParishAsset = onCall({ ...replayProtectedCallableOptions, concurrency: 1 }, async (request) => {
  assertVerifiedNonAnonymousUser(request);
  assertFreshAppCheck(request);
  const data = callableDataRecord(request.data);
  const uid = request.auth!.uid;
  await checkRateLimit(uid, 'uploadParishAsset', 20);
  const { graphic, churchId, parentId, prefix, sizeLimit } = await assetTarget(data, uid, true);
  const type = data.contentType;
  if (type !== 'image/png' && type !== 'image/webp' && (graphic || (type !== 'application/pdf' && type !== 'image/jpeg'))) {
    throw new HttpsError('invalid-argument', 'Unsupported file type.');
  }
  const name = graphic ? `${randomUUID()}.${type === 'image/png' ? 'png' : 'webp'}` : fileName(data.fileName);
  if (typeof data.content !== 'string' || !data.content || data.content.length > 4 * Math.ceil(sizeLimit / 3)) {
    throw new HttpsError('invalid-argument', 'Invalid file size.');
  }
  const bytes = Buffer.from(data.content, 'base64');
  if (!bytes.length || bytes.length >= sizeLimit || bytes.toString('base64') !== data.content || !matchesContentType(bytes, type)) {
    throw new HttpsError('invalid-argument', 'Invalid file content or size.');
  }
  const file = getStorage().bucket().file(prefix + name);
  const downloadToken = graphic ? randomUUID() : undefined;
  await file.save(bytes, {
    resumable: false,
    metadata: { contentType: type, cacheControl: graphic ? 'public,max-age=86400' : 'private,no-store',
      ...(downloadToken && { metadata: { churchId, eventId: parentId, firebaseStorageDownloadTokens: downloadToken } }) },
    ...(graphic && { preconditionOpts: { ifGenerationMatch: 0 } }),
  });
  if (!downloadToken) return { fileName: name };
  const endpoint = process.env.STORAGE_EMULATOR_HOST || 'https://firebasestorage.googleapis.com';
  const url = new URL(`/v0/b/${file.bucket.name}/o/${encodeURIComponent(file.name)}`, endpoint);
  url.searchParams.set('alt', 'media');
  url.searchParams.set('token', downloadToken);
  return { fileName: name, url: url.href };
});

export const readParishAsset = onCall({ ...appCheckCallableOptions, concurrency: 1 }, async (request) => {
  assertVerifiedNonAnonymousUser(request);
  const data = callableDataRecord(request.data);
  const { prefix, sizeLimit } = await assetTarget(data, request.auth!.uid, false);
  const file = getStorage().bucket().file(prefix + fileName(data.fileName));
  try {
    const [metadata] = await file.getMetadata();
    if (Number(metadata.size) >= sizeLimit) throw new HttpsError('failed-precondition', 'File exceeds the download limit.');
    const [content] = await file.bucket.file(file.name, { generation: metadata.generation }).download();
    return { content: content.toString('base64'), contentType: metadata.contentType };
  } catch (error) {
    if ((error as { code?: number })?.code === 404) throw new HttpsError('not-found', 'File not found.');
    throw error;
  }
});
