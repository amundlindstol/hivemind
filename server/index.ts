/**
 * Minimal API server (node:http, no framework):
 *   GET  /api/health  -> which AI engines are configured
 *   POST /api/plan    -> one planner attempt (the browser validates + retries)
 *   POST /api/decide  -> one typed decision from Claude or Jev
 * In production it also serves the built front-end from ./dist.
 */
import { createReadStream, existsSync, statSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { PlanRequestSchema } from "../src/ai/brief";
import { UpstreamError, decideWithClaude, planWithClaude } from "./anthropic";
import { config } from "./config";
import { decideWithJev } from "./jev";
import { RateLimiter } from "./rateLimit";
import { DecideRequestSchema } from "./schemas";

const limiter = new RateLimiter(config.rateLimitPerHour, config.dailyCap);
const DIST = resolve("dist");
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function send(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(data);
}

async function readJson(req: IncomingMessage, limit = 64_000): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new UpstreamError("Request body too large.", 413);
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new UpstreamError("Invalid JSON.", 400);
  }
}

function clientIp(req: IncomingMessage): string {
  const fwd = req.headers["x-forwarded-for"];
  const first = Array.isArray(fwd) ? fwd[0] : fwd?.split(",")[0];
  return (first ?? req.socket.remoteAddress ?? "unknown").trim();
}

async function handleApi(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  if (path === "/api/health" && req.method === "GET") {
    send(res, 200, {
      claude: !!config.anthropicKey,
      jev: !!config.typesafeKey,
      plannerModel: config.plannerModel,
      decisionModel: config.decisionModel,
    });
    return;
  }
  if (req.method !== "POST") return send(res, 405, { error: "Method not allowed" });
  const body = await readJson(req);

  if (path === "/api/plan") {
    const parsed = PlanRequestSchema.safeParse(body);
    if (!parsed.success) return send(res, 400, { error: "Invalid plan request", issues: parsed.error.issues.slice(0, 5) });
    if (!config.anthropicKey) return send(res, 503, { error: "No ANTHROPIC_API_KEY on the server; use the offline planner." });
    const gate = limiter.check(clientIp(req));
    if (!gate.ok) return send(res, 429, { error: gate.reason });
    const out = await planWithClaude(parsed.data);
    return send(res, 200, out);
  }

  if (path === "/api/decide") {
    const parsed = DecideRequestSchema.safeParse(body);
    if (!parsed.success) return send(res, 400, { error: "Invalid decision request", issues: parsed.error.issues.slice(0, 5) });
    const d = parsed.data;
    if (d.provider === "claude" && !config.anthropicKey) return send(res, 503, { error: "Claude is not configured on the server." });
    if (d.provider === "jev" && !config.typesafeKey) return send(res, 503, { error: "Jev is not configured on the server." });
    const gate = limiter.check(clientIp(req));
    if (!gate.ok) return send(res, 429, { error: gate.reason });
    const out = d.provider === "claude" ? await decideWithClaude(d) : await decideWithJev(d);
    return send(res, 200, out);
  }

  send(res, 404, { error: "Not found" });
}

function serveStatic(req: IncomingMessage, res: ServerResponse, path: string): void {
  if (!existsSync(DIST)) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Front-end not built. Run `npm run build`, or use `npm run dev` for development.");
    return;
  }
  let file = normalize(join(DIST, decodeURIComponent(path)));
  if (!file.startsWith(DIST)) {
    res.writeHead(403);
    res.end();
    return;
  }
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(DIST, "index.html");
  const type = MIME[extname(file)] ?? "application/octet-stream";
  const immutable = file.includes(`${DIST}/assets/`);
  res.writeHead(200, { "content-type": type, "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache" });
  createReadStream(file).pipe(res);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  try {
    if (url.pathname.startsWith("/api/")) await handleApi(req, res, url.pathname);
    else serveStatic(req, res, url.pathname);
  } catch (e) {
    if (e instanceof UpstreamError) send(res, e.status, { error: e.message });
    else {
      console.error(e);
      send(res, 500, { error: "Internal error" });
    }
  }
});

server.listen(config.port, () => {
  console.log(
    `hivemind API on http://localhost:${config.port}  (claude: ${config.anthropicKey ? config.plannerModel : "off"}, jev: ${config.typesafeKey ? "on" : "off"})`,
  );
});
