import * as v1 from 'firebase-functions/v1';
import { FieldValue } from 'firebase-admin/firestore';
import { db } from '../shared/firebase';
import { getStorage } from 'firebase-admin/storage';
import { AUTH_TRIGGER_REGION } from '../shared/regions';
import { normalizeEmail } from '../shared/security';

export const onUserDeleted = v1.runWith({ failurePolicy: true }).region(AUTH_TRIGGER_REGION).auth.user().onDelete(async (user) => {
  const uid = user.uid;
  // An unverified signup does not prove ownership of the recipient's mailbox.
  const email = user.email && user.emailVerified ? normalizeEmail(user.email) : null;

  const membershipsSnap = await db
    .collection('users')
    .doc(uid)
    .collection('churchMemberships')
    .get();

  const [sentInvitesSnap, receivedInvitesSnap, tokenOwners, memberDocs, customerOrders, ticketPurchases, attendance] = await Promise.all([
    db.collection('invitations').where('invitedBy', '==', uid).get(),
    email ? db.collection('invitations').where('inviteeEmail', '==', email).get() : null,
    db.collection('pushTokenOwners').where('userId', '==', uid).get(),
    db.collectionGroup('members').where('userId', '==', uid).get(),
    db.collection('eventOrderPrivate').where('requestUserId', '==', uid).get(),
    db.collection('eventTicketPurchases').where('userId', '==', uid).get(),
    db.collection('eventCheckIns').where('userId', '==', uid).get(),
  ]);

  const BATCH_LIMIT = 490;
  let currentBatch = db.batch();
  let opCount = 0;

  const flushIfNeeded = async () => {
    if (opCount >= BATCH_LIMIT) {
      await currentBatch.commit();
      currentBatch = db.batch();
      opCount = 0;
    }
  };

  for (const membershipDoc of membershipsSnap.docs) {
    await flushIfNeeded();
    const churchId = membershipDoc.id;
    currentBatch.delete(db.collection('churches').doc(churchId).collection('members').doc(uid));
    opCount++;
    await flushIfNeeded();
    currentBatch.delete(membershipDoc.ref);
    opCount++;
  }

  await flushIfNeeded();
  currentBatch.delete(db.collection('users').doc(uid));
  opCount++;

  const extraDeletes = new Map<string, FirebaseFirestore.DocumentReference>();
  for (const doc of [...sentInvitesSnap.docs, ...(receivedInvitesSnap?.docs ?? []), ...memberDocs.docs, ...attendance.docs]) {
    extraDeletes.set(doc.ref.path, doc.ref);
  }
  for (const ref of extraDeletes.values()) {
    await flushIfNeeded(); currentBatch.delete(ref); opCount++;
  }
  for (const privateOrder of customerOrders.docs) {
    const orderRef = db.collection('eventOrders').doc(privateOrder.id);
    const order = await orderRef.get();
    if (order.exists) {
      await flushIfNeeded();
      currentBatch.update(orderRef, { customerName: 'Deleted account', customerEmail: '', customerPhone: '', specialInstructions: '' });
      opCount++;
    }
    await flushIfNeeded(); currentBatch.delete(privateOrder.ref); opCount++;
  }
  for (const purchase of ticketPurchases.docs) {
    if (purchase.data().checkoutParams?.customer_email) {
      await flushIfNeeded();
      currentBatch.update(purchase.ref, { 'checkoutParams.customer_email': FieldValue.delete() });
      opCount++;
    }
  }

  await currentBatch.commit();
  // A shared device may register for another account while deletion is running.
  // Only remove ownership that still belongs to the deleted account at commit.
  for (const tokenOwner of tokenOwners.docs) {
    await db.runTransaction(async (tx) => {
      const currentOwner = await tx.get(tokenOwner.ref);
      if (currentOwner.data()?.userId === uid) tx.delete(tokenOwner.ref);
    });
  }
  await getStorage().bucket().deleteFiles({ prefix: `users/${uid}/` });
  console.log(`Cleaned up Firestore data for deleted user ${uid}`);
});
