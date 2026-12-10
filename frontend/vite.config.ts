import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    host: '127.0.0.1',
    proxy: {
      '/api': { target: 'http://localhost:8080' },
      '/auth': { target: 'http://localhost:8080' },
      '/basket': { target: 'http://localhost:8080' },
      '/doji-coil': { target: 'http://localhost:8080' },
      // Tweet feed module endpoints (the spec's paths sit outside /api); the bare
      // /tweet-feed page stays with the React app.
      '/tweet-feed/api': { target: 'http://localhost:8080' },
      '/tweet-feed/poll': { target: 'http://localhost:8080' },
      '/tweet-feed/reparse': { target: 'http://localhost:8080' },
      '/tweet-feed/health': { target: 'http://localhost:8080' },
      '/tweet-feed/outcomes': { target: 'http://localhost:8080' },
      '/tweet-feed/extract': { target: 'http://localhost:8080' },
      '/tweet-feed/x': { target: 'http://localhost:8080' },
    },
  },
});
