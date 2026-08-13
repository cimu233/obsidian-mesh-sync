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
      "obsidianmd/ui/sentence-case": ["warn", { acronyms: ["IP", "LAN", "TCP", "QR"] }]
    }
  },
  {
    files: ["src/transport/desktopLanTransport.ts", "src/pairing.ts"],
    languageOptions: {
      globals: { require: "readonly" }
    },
    rules: {
      "@typescript-eslint/no-require-imports": "off"
    }
  }
]);
