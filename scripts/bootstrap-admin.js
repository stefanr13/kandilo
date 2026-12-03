/**
 * One-time bootstrap: creates the Firebase Auth account for the given email,
 * then grants the priest role only after the account owner verifies their email.
 * For a new account, sign in and verify the address, then rerun this script.
 *
 * Usage: KANDILO_BOOTSTRAP_PASSWORD='...' node scripts/bootstrap-admin.js <email> <displayName> <churchId> --confirm-project kandilo-2f7a9
 */

import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

const expectedProjectId = 'kandilo-2f7a9';
const password = process.env.KANDILO_BOOTSTRAP_PASSWORD;

function usage() {
  console.error(`Usage: KANDILO_BOOTSTRAP_PASSWORD='...' node scripts/bootstrap-admin.js <email> <displayName> <churchId> --confirm-project ${expectedProjectId}`);
}

function fail(message) {
  console.error(message);
  usage();
  process.exit(1);
}

function parseArgs(rawArgs) {
  const positional = [];
  let confirmProject = '';

  for (let index = 0; index < rawArgs.length; index += 1) {
    const arg = rawArgs[index];
    if (arg === '--confirm-project') {
      const value = rawArgs[index + 1];
      if (!value || value.startsWith('--')) {
        fail('Missing value for --confirm-project.');
      }
      confirmProject = value;
      index += 1;
    } else if (arg.startsWith('--')) {
      fail(`Unknown argument ${arg}.`);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length !== 3) {
    fail('Expected exactly <email>, <displayName>, and <churchId>.');
  }

  return {
    email: positional[0],
    displayName: positional[1],
    churchId: positional[2],
    confirmProject,
  };
}

function assertExpectedProjectConfirmation(confirmProject) {
  if (confirmProject !== expectedProjectId) {
    fail(`Refusing to bootstrap a priest account without --confirm-project ${expectedProjectId}.`);
  }
}

const { email, displayName, churchId, confirmProject } = parseArgs(process.argv.slice(2));

if (!email || !password || !displayName || !churchId) {
  fail('Missing email, display name, church ID, or KANDILO_BOOTSTRAP_PASSWORD.');
}
assertExpectedProjectConfirmation(confirmProject);

const app = initializeApp({ credential: applicationDefault(), projectId: expectedProjectId });
const auth = getAuth(app);
const db = getFirestore(app);

async function run() {
  // 1. Fetch the church document before creating an Auth account.
  const churchDoc = await db.collection('churches').doc(churchId).get();
  if (!churchDoc.exists) {
    console.error(`Church "${churchId}" not found.`);
    process.exit(1);
  }
  const church = churchDoc.data();

  let user;
  try {
    user = await auth.getUserByEmail(email);
  } catch (error) {
    if (error.code !== 'auth/user-not-found') throw error;
    user = await auth.createUser({ email, password, displayName });
  }
  if (user.disabled || !user.emailVerified) {
    throw new Error('Priest access requires an enabled account with a verified email. Sign in, verify the address, and rerun this command.');
  }

  const uid = user.uid;
  const now = FieldValue.serverTimestamp();
  const profileRef = db.collection('users').doc(uid);
  const memberRef = churchDoc.ref.collection('members').doc(uid);
  const membershipRef = profileRef.collection('churchMemberships').doc(churchId);
  await db.runTransaction(async (tx) => {
    const [profile, member, membership] = await tx.getAll(profileRef, memberRef, membershipRef);
    if (!profile.exists) {
      tx.create(profileRef, {
        email: user.email, displayName, photoURL: user.photoURL ?? null, preferredLanguage: 'English',
        phone: '', ministries: [], description: '', showInDirectory: false, fcmTokens: [], createdAt: now,
      });
    }
    const roleFields = { userId: uid, churchId, role: 'priest', status: 'active' };
    tx.set(memberRef, {
      ...roleFields, displayName, email: user.email, photoURL: user.photoURL ?? null,
      joinedAt: member.get('joinedAt') ?? now,
    }, { merge: true });
    tx.set(membershipRef, {
      ...roleFields, churchName: church.name, imageURL: church.imageURL ?? '', location: church.location ?? '',
      churchActive: church.isActive === true, joinedAt: membership.get('joinedAt') ?? now,
    }, { merge: true });
  });

  console.log('');
  console.log(`✓ Auth account ready     : ${email}`);
  console.log(`✓ Firestore profile ready: users/${uid}`);
  console.log(`✓ Priest membership set  : ${church.name} (${churchId})`);
  console.log('');
  console.log('Sign in at https://kandilo-2f7a9.web.app with the email and password you provided.');
}

run().catch((err) => {
  console.error('Error:', err.message);
  process.exit(1);
});
