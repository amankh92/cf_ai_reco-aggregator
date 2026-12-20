import { defineConfig } from "vitest/config";

// Unit tests run in Node. They do not load the Cloudflare Vite plugin.
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
});
