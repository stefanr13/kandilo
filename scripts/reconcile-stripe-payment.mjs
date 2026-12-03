#!/usr/bin/env node
import { createRequire } from 'node:module';
const args = process.argv.slice(2);
const usage = 'Usage: npm run reconcile:stripe-payment -- evt_EVENT [--apply]';
if (args.includes('--help') || !args.length) {
  console.log(usage);
} else if (!/^evt_[A-Za-z0-9_-]{1,120}$/.test(args[0]) || args.length > 2 || (args[1] && args[1] !== '--apply')) {
  console.error(usage);
  process.exitCode = 1;
} else {
  try {
    if (process.env.FUNCTIONS_EMULATOR || process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Use the payment emulator tests for local data.');
    const project = 'kandilo-2f7a9';
    if (!process.env.GCLOUD_PROJECT || process.env.GCLOUD_PROJECT !== project) throw new Error('Set GCLOUD_PROJECT to the intended production project kandilo-2f7a9.');
    process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: project });
    const requireFunctions = createRequire(new URL('../functions/package.json', import.meta.url));
    const { reconcilePaymentReview } = requireFunctions('./lib/modules/giving/reconcile-payment-review.js');
    console.log(await reconcilePaymentReview(args[0], args[1] === '--apply'));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Reconciliation failed.');
    process.exitCode = 1;
  }
}
