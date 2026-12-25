import { defineConfig } from 'vite';
import { resolve } from 'node:path';

const __dirname = import.meta.dirname;

// Собирает страницы (главная, партия, админка) в dist/client.
export default defineConfig({
  root: 'src/client',
  publicDir: resolve(__dirname, 'public'),
  build: {
    outDir: resolve(__dirname, 'dist/client'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: resolve(__dirname, 'src/client/index.html'),
        game: resolve(__dirname, 'src/client/game.html'),
        admin: resolve(__dirname, 'src/client/admin.html'),
      },
    },
  },
});
