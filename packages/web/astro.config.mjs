// @ts-check
import { defineConfig } from 'astro/config';
import react from '@astrojs/react';

import tailwindcss from '@tailwindcss/vite';

// https://astro.build/config
export default defineConfig({
  site: 'https://claude-plugins.dev',
  // Astro 7 defaults to JSX whitespace rules, which drop spaces before inline links in our copy
  compressHTML: true,
  integrations: [
    react(),
  ],
  // Alchemy's Cloudflare.Website.Astro injects the Workers adapter (see alchemy.run.ts)
  output: 'server',
  vite: {
    plugins: [tailwindcss()],
    ssr: {
      noExternal: ['react-tweet']
    }
  },
});
