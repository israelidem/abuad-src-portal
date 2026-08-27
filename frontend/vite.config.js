import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
  ],

  build: {
    rollupOptions: {
      output: {
        /**
         * Vendor splitting.
         *
         * Without this everything third-party ends up in the single entry chunk,
         * so a one-line change to a component invalidates React, the router and
         * Supabase's client along with it — every deploy became a full
         * re-download for every returning user, despite `/assets/*` being served
         * `immutable` by Vercel.
         *
         * The three groups are chosen by how often they change and who needs
         * them, not by size alone:
         *
         *   `react`     React and the router. Changes only on a dependency
         *               upgrade, so it stays cached across essentially every
         *               deploy. It is also on the critical path for every page,
         *               which is why it is first and separate.
         *
         *   `supabase`  The auth client. Large, needed on every page (the api
         *               client reads the session from it), and versioned
         *               independently of our code.
         *
         *   `charts`    Recharts, ~400 kB. Only the admin analytics page imports
         *               it. Naming it here does not *add* a download for anyone —
         *               that page is already lazy — but it stops the chart code
         *               being duplicated into any other lazy chunk that happens
         *               to touch it, and keeps it out of the shared vendor chunk
         *               a student does download.
         *
         * Everything else is left to Rollup, which already splits per lazy route.
         * Over-specifying here would fight the automatic splitting rather than
         * help it.
         */
        manualChunks: (id) => {
          if (!id.includes('node_modules')) return undefined;

          if (id.includes('recharts') || id.includes('d3-')) return 'charts';
          if (id.includes('@supabase')) return 'supabase';
          if (
            id.includes('/react/') ||
            id.includes('/react-dom/') ||
            id.includes('react-router')
          ) {
            return 'react';
          }

          return undefined;
        },
      },
    },
  },
})
