import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    exclude: ["bench/**", "node_modules/**", "dist/**", "src-tauri/**"],
  },
});
