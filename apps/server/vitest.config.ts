import { configDefaults, defineProject } from "vitest/config";

// Unit tests only; `*.it.test.ts` need Docker and run with `npm run test:integration`.
export default defineProject({
  test: {
    name: "@trama/server",
    exclude: [...configDefaults.exclude, "**/*.it.test.ts"],
  },
});
