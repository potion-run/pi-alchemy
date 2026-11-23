import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const packageRoot = new URL("../../src/", import.meta.url).pathname;

// Alchemy injects its resource-aware Cloudflare plugin into this Vite run;
// importing `@cloudflare/vite-plugin` here would start a second workerd.
//
// The app consumes the workspace package from source, so a change in
// `src/` is what the client and the Worker bundle see.
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: [
      { find: "@potion.run/pi-alchemy", replacement: packageRoot },
      { find: /^@potion\.run\/pi-alchemy\/(.*)$/, replacement: `${packageRoot}$1` },
    ],
  },
});
