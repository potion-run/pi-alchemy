import { defineConfig } from "vite";

const packageRoot = new URL("../../src/", import.meta.url).pathname;

// Alchemy injects its resource-aware Cloudflare plugin into this Vite run, so
// the app imports no Cloudflare plugin itself. The client consumes the
// workspace package from source, so an edit in `src/` is what it bundles.
export default defineConfig({
  resolve: {
    alias: [
      { find: "@potion.run/pi-alchemy", replacement: packageRoot },
      { find: /^@potion\.run\/pi-alchemy\/(.*)$/, replacement: `${packageRoot}$1` },
    ],
  },
});
