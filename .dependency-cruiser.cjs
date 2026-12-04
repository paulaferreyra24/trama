// Layer rules from CLAUDE.md §2, checked by `npm run deps` (part of `npm run check`).
const TESTS = "\\.test\\.tsx?$";

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "board-is-pure",
      comment:
        "R1: packages/board imports nothing outside itself — no npm packages, no node:*, no DOM.",
      severity: "error",
      from: { path: "^packages/board/src", pathNot: TESTS },
      to: { pathNot: "^packages/board/src" },
    },
    {
      name: "protocol-only-needs-board-and-zod",
      comment: "packages/protocol is shared by both ends: only the board model and zod.",
      severity: "error",
      from: { path: "^packages/protocol/src", pathNot: TESTS },
      to: { pathNot: ["^packages/(protocol|board)/src", "(^|/)node_modules/zod/"] },
    },
    {
      name: "application-has-no-adapters",
      comment: "R2: use cases depend on ports, never on adapters, the API or I/O libraries.",
      severity: "error",
      from: { path: "^apps/server/src/application" },
      to: {
        path: [
          "^apps/server/src/(infrastructure|api)/",
          "(^|/)node_modules/(fastify|@fastify/[^/]+|pg|ws)/",
        ],
      },
    },
    {
      name: "infrastructure-not-api",
      comment: "R3: adapters never reach into the API layer.",
      severity: "error",
      from: { path: "^apps/server/src/infrastructure" },
      to: { path: "^apps/server/src/api/" },
    },
    {
      name: "sync-has-no-react",
      comment: "R4: the sync engine is plain TypeScript so it can be tested without a DOM.",
      severity: "error",
      from: { path: "^apps/web/src/sync" },
      to: { path: ["^apps/web/src/ui/", "(^|/)node_modules/(react|react-dom)/"] },
    },
    {
      name: "server-and-web-apart",
      comment: "R4: the server and the web app share code only through packages/.",
      severity: "error",
      from: { path: "^apps/(server|web)/" },
      to: { path: "^apps/(server|web)/", pathNot: "^apps/$1/" },
    },
    {
      name: "no-circular",
      severity: "error",
      from: {},
      to: { circular: true },
    },
    {
      name: "not-to-unresolvable",
      severity: "error",
      from: {},
      to: { couldNotResolve: true },
    },
    {
      name: "declared-in-own-package",
      comment:
        "A workspace imports only packages its own package.json lists. npm hoists every " +
        "package to the root, which hides a missing one until a production install of " +
        "that workspace leaves it out. Tests and tool configs use the root's dev tools.",
      severity: "error",
      from: { pathNot: "([.]test[.]tsx?|(^|/)vite(st)?[.]config[.]ts)$" },
      to: { dependencyTypes: ["npm-no-pkg", "npm-unknown"] },
    },
  ],
  options: {
    doNotFollow: { path: "(^|/)node_modules/" },
    exclude: { path: "(^|/)(dist|coverage)/" },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "types", "default"],
      extensions: [".ts", ".tsx", ".js"],
    },
    reporterOptions: { text: { highlightFocused: true } },
  },
};
