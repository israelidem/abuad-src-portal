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
         * `immutable`.
         *
         * The two groups are chosen by how often they change and who needs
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
         * Everything else is left to Rollup/Rolldown, which already splits per
         * lazy route. Over-specifying here fights the automatic splitting
         * rather than helping it — see the note on `charts` below for what that
         * cost.
         *
         * WHY `charts` IS NO LONGER A NAMED CHUNK
         * ------------------------------------------------------------
         * Recharts (~409 kB raw, ~116 kB gzipped) used to be named here, on the
         * stated reasoning that "naming it does not *add* a download for anyone
         * — that page is already lazy". Measured against the built output, that
         * was wrong.
         *
         * Naming a manual chunk promotes it into the entry's preload set, and
         * `dist/index.html` emitted:
         *
         *   <link rel="modulepreload" href="/assets/charts-*.js">
         *
         * `modulepreload` is a high-priority fetch on the critical path. So
         * every visitor — including a signed-out student on the home page, who
         * cannot reach /admin/analytics at all — downloaded ~116 kB gzipped of
         * charting code they never execute. On a mid-range phone over Nigerian
         * mobile data that is the single largest avoidable item in the first
         * paint.
         *
         * Left unnamed, recharts lands inside the `Analytics` lazy chunk, which
         * is fetched only when a staff member opens that route. The
         * de-duplication argument for naming it does not apply: `Analytics.jsx`
         * is the only module in the codebase that imports recharts, so there is
         * no second lazy chunk for it to be copied into.
         *
         * If a second page ever charts something, re-introducing the group is
         * correct — but check `dist/index.html` afterwards and confirm no
         * modulepreload appears for it.
         */
        manualChunks: (id) => {
          if (!id.includes('node_modules')) return undefined;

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
