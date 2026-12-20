import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";
import { readFileSync } from "fs";

const packageJson = JSON.parse(readFileSync("./package.json", "utf-8"));

const host = process.env.TAURI_DEV_HOST;

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [tailwindcss()],

  define: {
    __APP_VERSION__: JSON.stringify(packageJson.version),
  },

  build: {
    chunkSizeWarningLimit: 2600,
    // Keep Monaco's icon glyphs inside its lazy stylesheet.
    assetsInlineLimit: file => file.endsWith("/codicon.ttf") ? true : undefined,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('/node_modules/effect/dist/ui/'))
            return 'vendor-effect-ui';
          if (id.includes('/node_modules/effect/dist/'))
            return 'vendor-effect-core';
          if (id.includes('/node_modules/@tauri-apps/')) return 'vendor-tauri';
          if (
            id.includes('/node_modules/lucide/') ||
            id.includes('/node_modules/tailwind-merge/')
          )
            return 'vendor-ui';
        },
      },
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell vite to ignore watching `src-tauri` and benchmark fixtures
      ignored: ["**/src-tauri/**", "**/bench/**"],
    },
  },
});