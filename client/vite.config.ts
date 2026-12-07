import { loadEnv } from 'vite';
import { defineConfig, type Plugin } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { apiProxy } from './api-proxy';

const apiTarget = process.env.ORCFLIX_API ?? 'http://localhost:3001';

// `vite build --mode webos` (bun run webos:build): the bundle runs from file:// inside the LG
// TV app. Chromium refuses module scripts and crossorigin assets from file:// (origin null),
// so the TV build is one classic deferred IIFE script with relative asset paths.
const WEBOS_MODE = 'webos';

function classicScripts(): Plugin {
  return {
    name: 'orcflix:webos-classic-scripts',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler: (html) =>
        html
          .replace(/<script type="module" crossorigin/g, '<script defer')
          .replace(/<script type="module"/g, '<script defer')
          .replace(/ crossorigin(?=[ >])/g, ''),
    },
  };
}

export default defineConfig(({ mode, command }) => {
  const webos = mode === WEBOS_MODE;
  // The TV build has no default server: fail the build, not the app on the TV.
  const apiBase = process.env.VITE_API_BASE ?? loadEnv(mode, process.cwd(), 'VITE_').VITE_API_BASE;
  if (webos && command === 'build' && !apiBase?.trim()) {
    throw new Error(
      "VITE_API_BASE is required for the TV build: http://<server-ip>:3001, or '/' behind vite preview " +
        '(bun run webos:build reads API_BASE from webos/.env)',
    );
  }
  return {
    plugins: [react(), ...(webos ? [classicScripts()] : [])],
    base: webos ? './' : '/',
    server: {
      port: 5173,
      host: true,
      proxy: apiProxy(apiTarget),
    },
    preview: {
      proxy: apiProxy(apiTarget),
    },
    build: webos
      ? {
          outDir: 'dist-webos',
          // Syntax for webOS 5+ (Chromium 68, 2020 TVs); APIs are not polyfilled.
          target: 'chrome68',
          cssTarget: 'chrome68',
          modulePreload: false,
          assetsInlineLimit: 0,
          cssCodeSplit: false,
          rolldownOptions: {
            // One file: ui-sdk's lazy import() is inlined, so the preload helper's
            // import.meta.url (empty in an IIFE) is never used.
            output: { format: 'iife' as const, codeSplitting: false },
            onLog(level, log, handler) {
              if (log.code !== 'EMPTY_IMPORT_META') handler(level, log);
            },
          },
        }
      : {},
    test: {
      environment: 'jsdom',
      setupFiles: ['./src/test-setup.ts'],
    },
  };
});
