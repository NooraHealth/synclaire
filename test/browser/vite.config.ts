import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

export default defineConfig({
  root: __dirname,
  server: {
    fs: {
      allow: [rootDir],
    },
  },
  optimizeDeps: {
    exclude: ['@journeyapps/wa-sqlite'],
  },
  worker: {
    format: 'es',
  },
});
