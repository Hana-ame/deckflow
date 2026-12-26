import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import {defineConfig, type Connect, type Plugin} from 'vite';
import {createSourceFieldApp} from './server/sourceFieldServer.ts';

function sourceFieldApiPlugin(): Plugin {
  return {
    name: 'sourcefield-api',
    configureServer(server) {
      server.middlewares.use(
        createSourceFieldApp() as unknown as Connect.NextHandleFunction
      );
    },
    configurePreviewServer(server) {
      server.middlewares.use(
        createSourceFieldApp() as unknown as Connect.NextHandleFunction
      );
    },
  };
}

export default defineConfig(() => {
  return {
    // GitHub Pages 项目页在 /<repo>/ 子路径下；本地与 Pages 部署共用同一配置。
    base: process.env.VITE_BASE_PATH || '/',
    plugins: [react(), tailwindcss(), sourceFieldApiPlugin()],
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