import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const apiPort = process.env.QUILLBOT_API_PORT || '4173';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${apiPort}`,
        changeOrigin: true
      },
      '/ws': {
        target: `ws://127.0.0.1:${apiPort}`,
        ws: true
      }
    }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true
  }
});
