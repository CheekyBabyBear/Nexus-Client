import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const API = process.env.NEXUS_API ?? 'http://localhost:4000';

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { '/api': API, '/uploads': API, '/media': API, '/ws': { target: API.replace(/^http/, 'ws'), ws: true } } },
  build: { target: 'es2020', cssCodeSplit: true, chunkSizeWarningLimit: 700 },
});
