#!/usr/bin/env node

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadEnv } from 'vite';

const webConfigKeys = {
  apiKey: 'VITE_FIREBASE_API_KEY',
  authDomain: 'VITE_FIREBASE_AUTH_DOMAIN',
  projectId: 'VITE_FIREBASE_PROJECT_ID',
  storageBucket: 'VITE_FIREBASE_STORAGE_BUCKET',
  messagingSenderId: 'VITE_FIREBASE_MESSAGING_SENDER_ID',
  appId: 'VITE_FIREBASE_APP_ID',
};

export function writeFirebaseMessagingConfig(env, requireFullAppConfig = false) {
  const config = Object.fromEntries(Object.entries(webConfigKeys).map(([key, name]) => [key, env[name]?.trim()]));
  const missing = Object.values(webConfigKeys).filter((name) => !env[name]?.trim());
  if (requireFullAppConfig) {
    const required = [...Object.values(webConfigKeys), 'VITE_FIREBASE_APP_CHECK_SITE_KEY'];
    const invalid = required.filter((name) => !env[name]?.trim() || /^(your-|AIza\.\.\.|6L\.\.\.)/i.test(env[name].trim()));
    if (invalid.length) throw new Error(`Set the Firebase web configuration before building: ${invalid.join(', ')}`);
    if (env.VITE_USE_FIREBASE_EMULATORS === 'true') {
      throw new Error('Disable VITE_USE_FIREBASE_EMULATORS for a full-app production build.');
    }
  }

  writeFileSync(resolve('public/firebase-messaging-sw-config.js'),
    `// Generated from the Firebase web configuration.\nself.KANDILO_FIREBASE_MESSAGING_CONFIG = ${JSON.stringify(missing.length ? null : config, null, 2)};\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  writeFirebaseMessagingConfig(loadEnv('development', process.cwd()));
}
