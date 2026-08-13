import tsparser from "@typescript-eslint/parser";
import { defineConfig } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
  ...obsidianmd.configs.recommended,
  {
    ignores: ["main.js", "node_modules/**", "coverage/**"]
  },
  {
    files: ["src/**/*.ts"],
    languageOptions: {
      parser: tsparser,
      parserOptions: {
        project: "./tsconfig.json",
        tsconfigRootDir: import.meta.dirname
      }
    },
    rules: {
      "obsidianmd/ui/sentence-case": ["warn", { acronyms: ["IP", "LAN", "TCP", "Wi-Fi"] }]
    }
  },
  {
    files: ["src/syncEngine.ts", "src/transport/**/*.ts"],
    rules: {
      "obsidianmd/prefer-window-timers": "off"
    }
  },
  {
    files: ["src/crypto.ts", "src/protocol.ts", "src/transport/desktopLanTransport.ts"],
    rules: {
      "obsidianmd/no-nodejs-modules": "off",
      "no-undef": "off"
    }
  }
]);
