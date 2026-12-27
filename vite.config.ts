import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig, type Connect, type Plugin} from 'vite';
import {createDeckFlowApp} from './server/deckflowServer.ts';

function deckFlowApiPlugin(): Plugin {
  return {
    name: 'deckflow-api',
    configureServer(server) {
      server.middlewares.use(
        createDeckFlowApp() as unknown as Connect.NextHandleFunction
      );
    },
    configurePreviewServer(server) {
      server.middlewares.use(
        createDeckFlowApp() as unknown as Connect.NextHandleFunction
      );
    },
  };
}

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss(), deckFlowApiPlugin()],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});