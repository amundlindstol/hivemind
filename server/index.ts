/**
 * Minimal API server (node:http, no framework):
 *   GET  /api/health  -> which AI engines are configured
 *   POST /api/plan    -> one planner attempt (the browser validates + retries)
 *   POST /api/decide  -> one typed decision from Claude or Jev
 * In production it also serves the built front-end from ./dist. Handlers live in app.ts.
 */
import { createServer } from "node:http";
import { createHandler } from "./app";
import { config } from "./config";

const server = createServer(createHandler());

server.listen(config.port, () => {
  console.log(
    `hivemind API on http://localhost:${config.port}  (claude: ${config.anthropicKey ? config.plannerModel : "off"}, jev: ${config.typesafeKey ? "on" : "off"})`,
  );
});
