import { defineConfig } from "vitest/config";

const packageRoot = new URL("../../src/", import.meta.url).pathname;

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
  resolve: {
    // Test the workspace package from source, without requiring `lib/`.
    alias: [
      { find: "@potion.run/pi-alchemy", replacement: packageRoot },
      { find: /^@potion\.run\/pi-alchemy\/(.*)$/, replacement: `${packageRoot}$1` },
    ],
  },
});
