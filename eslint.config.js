import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig(
  { ignores: ["**/node_modules/", "**/dist/", "coverage/", "test-results/", "playwright-report/"] },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
    },
  },
  {
    files: ["**/*.js", "**/*.cjs"],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { globals: globals.node },
  },
  {
    files: ["apps/web/**/*.{ts,tsx}"],
    extends: [reactHooks.configs.flat["recommended-latest"]],
    languageOptions: { globals: globals.browser },
  },
  {
    // R5: the board model never reads the clock or random numbers, so applying the same
    // operations always gives the same board, on the server and in every browser.
    files: ["packages/board/src/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "NewExpression[callee.name='Date']",
          message: "Board code takes time as a parameter (R5).",
        },
      ],
      "no-restricted-properties": [
        "error",
        { object: "Date", property: "now", message: "Board code takes time as a parameter (R5)." },
        {
          object: "Math",
          property: "random",
          message: "Ids and random choices arrive inside operations (R5).",
        },
      ],
      "no-restricted-globals": [
        "error",
        { name: "crypto", message: "Ids arrive inside operations (R5)." },
        { name: "performance", message: "Board code takes time as a parameter (R5)." },
      ],
    },
  },
);
