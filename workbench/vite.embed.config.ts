import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    outDir: 'dist-embed', emptyOutDir: true, cssCodeSplit: false,
    lib: { entry: fileURLToPath(new URL('./src/mount.tsx', import.meta.url)), formats: ['iife'], name: 'WorkbenchApp', fileName: () => 'workbench-app.js' },
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
})
