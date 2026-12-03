import { FieldValue } from 'firebase-admin/firestore';
import { isFunctionsEmulatorTestMode } from './emulatorTest';
import { createHash } from 'node:crypto';
import { auth, db, fcm } from './firebase';
import { sanitizedErrorContext } from './logging';

const INVALID_FCM_ERROR_CODES = new Set([
  'messaging/invalid-registration-token',
  'messaging/registration-token-not-registered',
]);
const MAX_TOKENS_PER_USER = 10;
const MAX_TOKENS_PER_FANOUT = 5000;

export async function notifyChurchMembers(
  churchId: string,
  title: string,
  body: string,
  data: Record<string, string> = {},
  targetRoles?: string[]
): Promise<{ sent: number; failed: number }> {
  const delivery = { sent: 0, failed: 0 };
  if (isFunctionsEmulatorTestMode()) {
    await db.collection('functionTestPushNotifications').add({
      churchId,
      title,
      body,
      data,
      targetRoles: targetRoles ?? ['member', 'admin', 'treasurer', 'priest'],
      recordedAt: FieldValue.serverTimestamp(),
    });
    return delivery;
  }

  let membersQuery: FirebaseFirestore.Query = db
    .collection('churches')
    .doc(churchId)
    .collection('members')
    .where('status', '==', 'active');

  if (targetRoles && targetRoles.length > 0) {
    membersQuery = membersQuery.where('role', 'in', targetRoles);
  }

  const membersSnap = await membersQuery.get();
  const uids = membersSnap.docs.map((d) => d.id);
  if (uids.length === 0) return delivery;

  const allTokens: string[] = [];
  const chunkSize = 500;

  for (let i = 0; i < uids.length; i += chunkSize) {
    const chunk = uids.slice(i, i + chunkSize);
    const usersSnap = await db.getAll(...chunk.map((uid) => db.collection('users').doc(uid)));
    for (const userDoc of usersSnap) {
      if (userDoc.exists) {
        const fcmTokens = Array.isArray(userDoc.data()?.fcmTokens) ? userDoc.data()?.fcmTokens : [];
        const cleanTokens = fcmTokens
          .filter((token: unknown): token is string => typeof token === 'string' && token.length > 0)
          .slice(-MAX_TOKENS_PER_USER);
        for (const token of cleanTokens) {
          allTokens.push(token);
          if (allTokens.length >= MAX_TOKENS_PER_FANOUT) {
            break;
          }
        }
        if (allTokens.length >= MAX_TOKENS_PER_FANOUT) {
          break;
        }
      }
    }
    if (allTokens.length >= MAX_TOKENS_PER_FANOUT) {
      console.warn('Notification fanout token cap reached', { churchId, cap: MAX_TOKENS_PER_FANOUT });
      break;
    }
  }

  const candidates = [...new Set(allTokens.filter(Boolean))];
  const recipients = new Set(uids);
  const tokenOwners = new Map<string, string>();
  for (let i = 0; i < candidates.length; i += 500) {
    const chunk = candidates.slice(i, i + 500);
    const owners = await db.getAll(...chunk.map((token) => db.collection('pushTokenOwners')
      .doc(createHash('sha256').update(token).digest('hex'))));
    owners.forEach((owner, index) => {
      const uid = owner.data()?.userId;
      if (typeof uid === 'string' && recipients.has(uid)) {
        tokenOwners.set(chunk[index], uid);
      }
    });
  }
  const owners = [...new Set(tokenOwners.values())];
  const activeOwners = new Set<string>();
  for (let i = 0; i < owners.length; i += 100) {
    const { users } = await auth.getUsers(owners.slice(i, i + 100).map((uid) => ({ uid })));
    users.forEach((user) => {
      if (!user.disabled && user.emailVerified) activeOwners.add(user.uid);
    });
  }
  const tokens = [...tokenOwners.keys()].filter((token) => activeOwners.has(tokenOwners.get(token)!));
  const staleTokensByUser = new Map<string, string[]>();

  for (let i = 0; i < tokens.length; i += 500) {
    const batch = tokens.slice(i, i + 500);
    let response;
    try {
      response = await fcm.sendEachForMulticast({
        tokens: batch,
        notification: { title, body },
        data,
        android: { priority: 'high' },
        apns: { payload: { aps: { sound: 'default' } } },
      });
    } catch (error) {
      delivery.failed += batch.length;
      console.error('Push batch failed.', sanitizedErrorContext(error));
      continue;
    }
    delivery.sent += response.successCount;
    delivery.failed += response.failureCount;

    response.responses.forEach((result, index) => {
      if (result.success || !result.error || !INVALID_FCM_ERROR_CODES.has(result.error.code)) {
        return;
      }

      const token = batch[index];
      const userId = tokenOwners.get(token);
      if (!userId) {
        return;
      }

      const userTokens = staleTokensByUser.get(userId) ?? [];
      userTokens.push(token);
      staleTokensByUser.set(userId, userTokens);
    });
  }

  if (staleTokensByUser.size) {
    const writer = db.bulkWriter();
    const removals = Array.from(staleTokensByUser, ([userId, staleTokens]) =>
      writer.update(db.collection('users').doc(userId), { fcmTokens: FieldValue.arrayRemove(...staleTokens) })
        .catch((error) => console.warn('Stale push token cleanup failed.', sanitizedErrorContext(error)))
    );
    await Promise.all([...removals, writer.close()]);
  }
  return delivery;
}
