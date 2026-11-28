import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    // 127.0.0.1 jawnie: samo „localhost” na Windows nasłuchuje tylko na IPv6 (::1) i adres http://127.0.0.1:5173 nie działa
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    // `npm run dev` otwiera panel w przeglądarce (SOLDESK_NO_OPEN=1 wyłącza)
    open: !process.env.SOLDESK_NO_OPEN,
    fs: { allow: [path.resolve(import.meta.dirname, '..')] },
    // port serwera przekazuje scripts/dev.mjs (PORT z .env, domyślnie 8787)
    proxy: { '/api': { target: `http://127.0.0.1:${process.env.PORT || 8787}`, changeOrigin: false } },
  },
  build: { outDir: 'dist', emptyOutDir: true, chunkSizeWarningLimit: 900 },
});
