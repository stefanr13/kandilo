import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig, loadEnv } from 'vite';
import { writeFirebaseMessagingConfig } from './scripts/write-firebase-messaging-sw-config.mjs';

export default defineConfig(({ command, mode, isPreview }) => {
  const env = loadEnv(mode, process.cwd());
  if (!isPreview) {
    writeFirebaseMessagingConfig(env, command === 'build' && env.VITE_COMING_SOON !== 'true');
  }
  // GEMINI_API_KEY is intentionally NOT injected into the client bundle.
  // It is a server-side secret used exclusively by the faithAiChat Cloud Function.
  // All VITE_-prefixed vars are loaded automatically by Vite from .env files.
  return {
    plugins: [react(), tailwindcss(), {
      name: 'local-storage-image-preview',
      apply: 'serve',
      transformIndexHtml(html) {
        // Emulator artwork uses HTTP on a different local port. Keep production
        // and native builds on the existing HTTPS-only image policy.
        return env.VITE_USE_FIREBASE_EMULATORS === 'true'
          ? html.replace("img-src 'self' data: blob: https:;", "img-src 'self' data: blob: https: http://127.0.0.1:9198 http://localhost:9198;")
          : html;
      },
    }],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify — file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
    },
  };
});
