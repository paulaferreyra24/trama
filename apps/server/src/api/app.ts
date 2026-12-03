import Fastify, { type FastifyInstance } from "fastify";

export interface AppOptions {
  readonly logger: boolean;
}

/** Composition root for HTTP and, from M2, the WebSocket protocol. */
export function buildApp(options: AppOptions): FastifyInstance {
  const app = Fastify({ logger: options.logger });

  app.get("/api/health", () => ({ status: "ok" }));

  return app;
}
