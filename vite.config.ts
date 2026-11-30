import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  // Vercel's Express runtime serves files from /public through its CDN.
  // Keep the existing public assets while writing the built app there.
  publicDir: false,
  build: {
    outDir: 'public',
    emptyOutDir: false,
  },
  server: {
    host: '0.0.0.0',
    port: 3000,
  },
});
