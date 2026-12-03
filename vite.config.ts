import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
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
        return process.env.VITE_USE_FIREBASE_EMULATORS === 'true'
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
