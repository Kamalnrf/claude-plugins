// @ts-check
import { defineConfig } from 'astro/config';
import react from '@astrojs/react';
import vercel from '@astrojs/vercel';

import tailwindcss from '@tailwindcss/vite';

// https://astro.build/config
export default defineConfig({
  site: 'https://claude-plugins.dev',
  // Astro 7 defaults to JSX whitespace rules, which drop spaces before inline links in our copy
  compressHTML: true,
  integrations: [
    react(),
  ],
  output: 'server',
  adapter: vercel({
    webAnalytics: {
      enabled: true,
    },
    maxDuration: 60,
  }),
  vite: {
    plugins: [tailwindcss()],
    ssr: {
      noExternal: ['react-tweet']
    }
  },
});
