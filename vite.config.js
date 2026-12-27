import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 3000,
    allowedHosts: true,
    // No automatic reload on file changes: refresh the browser explicitly
    // instead. Ignoring everything stops the watcher from triggering HMR or
    // full-page reloads on add/change.
    watch: {
      ignored: ['**/*'],
    },
  },
})
