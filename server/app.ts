/**
 * Request handling for the API server (node:http, no framework):
 *   GET  /api/health  -> which AI engines are configured
 *   POST /api/plan    -> one planner attempt (the browser validates + retries)
 *   POST /api/decide  -> one typed decision from Claude or Jev
 * In production it also serves the built front-end from ./dist.
 */
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { PlanRequestSchema } from "../src/ai/brief";
import { UpstreamError, askWithClaude, checkAnthropicKey, decideWithClaude, explainWithClaude, planWithClaude, reportWithClaude } from "./anthropic";
import { config } from "./config";
import { decideWithJev } from "./jev";
import { RateLimiter } from "./rateLimit";
import { AskRequestSchema, DecideRequestSchema, ExplainRequestSchema, ReportRequestSchema } from "./schemas";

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

/**
 * The client's address for rate limiting. X-Forwarded-For is only trusted behind a proxy
 * (TRUST_PROXY=1); otherwise any client could dodge the per-IP limit by sending the header.
 */
function clientIp(req: IncomingMessage): string {
  if (config.trustProxy) {
    const fwd = req.headers["x-forwarded-for"];
    const first = Array.isArray(fwd) ? fwd[0] : fwd?.split(",")[0];
    if (first?.trim()) return first.trim();
  }
  return req.socket.remoteAddress ?? "unknown";
}

/**
 * A key the browser sent with this request (a visitor's own, pasted for a demo), or "".
 * Used for this one call and never stored or logged. Calls on a visitor's key skip the
 * server's rate limit and daily cap: those protect the server's own key.
 */
function browserKey(req: IncomingMessage, header: "x-anthropic-key" | "x-typesafe-key"): string {
  const v = req.headers[header];
  const key = (Array.isArray(v) ? v[0] : v)?.trim() ?? "";
  if (!key) return "";
  if (key.length > 400 || !/^[\x21-\x7e]+$/.test(key)) throw new UpstreamError("That key doesn't look like an API key.", 400);
  return key;
}

async function handleApi(req: IncomingMessage, res: ServerResponse, path: string, limiter: RateLimiter): Promise<void> {
  if (path === "/api/health" && req.method === "GET") {
    send(res, 200, {
      claude: !!config.anthropicKey,
      jev: !!config.typesafeKey,
      // The browser may send its own keys (pasted for a demo, kept only in that tab).
      ownKeys: true,
      plannerModel: config.plannerModel,
      decisionModel: config.decisionModel,
    });
    return;
  }
  if (req.method !== "POST") return send(res, 405, { error: "Method not allowed" });
  const anthropicKey = browserKey(req, "x-anthropic-key");
  const typesafeKey = browserKey(req, "x-typesafe-key");
  const hasClaude = !!(anthropicKey || config.anthropicKey);
  /** The server's limits apply to its own key only. */
  const gateFor = (own: string) => (own ? ({ ok: true } as const) : limiter.check(clientIp(req)));

  if (path === "/api/check-key") {
    if (!anthropicKey) return send(res, 400, { error: "No key sent." });
    const gate = limiter.check(clientIp(req)); // not an AI call, but don't let it be used to test keys at speed
    if (!gate.ok) return send(res, 429, { error: gate.reason });
    await checkAnthropicKey(anthropicKey);
    return send(res, 200, { ok: true });
  }
  // Questions to the log carry the whole run's facts.
  const body = await readJson(req, path === "/api/ask" ? 160_000 : 64_000);

  if (path === "/api/plan") {
    const parsed = PlanRequestSchema.safeParse(body);
    if (!parsed.success) return send(res, 400, { error: "Invalid plan request", issues: parsed.error.issues.slice(0, 5) });
    if (!hasClaude) return send(res, 503, { error: "No ANTHROPIC_API_KEY on the server; use the offline planner." });
    const gate = gateFor(anthropicKey);
    if (!gate.ok) return send(res, 429, { error: gate.reason });
    const out = await planWithClaude(parsed.data, anthropicKey || undefined);
    return send(res, 200, out);
  }

  if (path === "/api/decide") {
    const parsed = DecideRequestSchema.safeParse(body);
    if (!parsed.success) return send(res, 400, { error: "Invalid decision request", issues: parsed.error.issues.slice(0, 5) });
    const d = parsed.data;
    if (d.provider === "claude" && !hasClaude) return send(res, 503, { error: "Claude is not configured on the server." });
    if (d.provider === "jev" && !(typesafeKey || config.typesafeKey)) return send(res, 503, { error: "Jev is not configured on the server." });
    const gate = gateFor(d.provider === "claude" ? anthropicKey : typesafeKey);
    if (!gate.ok) return send(res, 429, { error: gate.reason });
    const out = d.provider === "claude" ? await decideWithClaude(d, anthropicKey || undefined) : await decideWithJev(d, typesafeKey || undefined);
    return send(res, 200, out);
  }

  if (path === "/api/explain") {
    const parsed = ExplainRequestSchema.safeParse(body);
    if (!parsed.success) return send(res, 400, { error: "Invalid explain request", issues: parsed.error.issues.slice(0, 5) });
    if (!hasClaude) return send(res, 503, { error: "Claude is not configured on the server." });
    const gate = gateFor(anthropicKey);
    if (!gate.ok) return send(res, 429, { error: gate.reason });
    return send(res, 200, await explainWithClaude(parsed.data, anthropicKey || undefined));
  }

  if (path === "/api/report") {
    const parsed = ReportRequestSchema.safeParse(body);
    if (!parsed.success) return send(res, 400, { error: "Invalid report request", issues: parsed.error.issues.slice(0, 5) });
    if (!hasClaude) return send(res, 503, { error: "Claude is not configured on the server." });
    const gate = gateFor(anthropicKey);
    if (!gate.ok) return send(res, 429, { error: gate.reason });
    return send(res, 200, await reportWithClaude(parsed.data, anthropicKey || undefined));
  }

  if (path === "/api/ask") {
    const parsed = AskRequestSchema.safeParse(body);
    if (!parsed.success) return send(res, 400, { error: "Invalid question", issues: parsed.error.issues.slice(0, 5) });
    if (!hasClaude) return send(res, 503, { error: "Claude is not configured on the server." });
    const gate = gateFor(anthropicKey);
    if (!gate.ok) return send(res, 429, { error: gate.reason });
    return send(res, 200, await askWithClaude(parsed.data, anthropicKey || undefined));
  }

  send(res, 404, { error: "Not found" });
}

const COMPRESSIBLE = /\.(js|css|html|svg|json|txt)$/;
const gzipCache = new Map<string, Buffer>();

function serveStatic(req: IncomingMessage, res: ServerResponse, rawPath: string): void {
  const path = decodeURIComponent(rawPath); // throws URIError on malformed escapes -> 400
  if (!existsSync(DIST)) {
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("Front-end not built. Run `npm run build`, or use `npm run dev` for development.");
    return;
  }
  let file = normalize(join(DIST, path));
  if (file !== DIST && !file.startsWith(DIST + sep)) {
    res.writeHead(403);
    res.end();
    return;
  }
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(DIST, "index.html");
  const type = MIME[extname(file)] ?? "application/octet-stream";
  const immutable = file.includes(`${DIST}/assets/`);
  const headers: Record<string, string> = { "content-type": type, "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache", vary: "accept-encoding" };
  const accepts = /\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""));
  if (accepts && COMPRESSIBLE.test(file)) {
    // Text assets: gzip once, keep in memory (keyed by path and mtime, so a rebuild is picked up).
    const key = `${file}:${statSync(file).mtimeMs}`;
    let gz = gzipCache.get(key);
    if (!gz) gzipCache.set(key, (gz = gzipSync(readFileSync(file), { level: 9 })));
    res.writeHead(200, { ...headers, "content-encoding": "gzip", "content-length": String(gz.length) });
    res.end(gz);
    return;
  }
  res.writeHead(200, headers);
  createReadStream(file).pipe(res);
}

/** The whole server as a request handler, so tests can run it on a random port. */
export function createHandler(limiter = new RateLimiter(config.rateLimitPerHour, config.dailyCap)) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname.startsWith("/api/")) await handleApi(req, res, url.pathname, limiter);
      else serveStatic(req, res, url.pathname);
    } catch (e) {
      if (e instanceof UpstreamError) send(res, e.status, { error: e.message });
      else if (e instanceof URIError) send(res, 400, { error: "Bad request path." });
      else {
        console.error(e);
        send(res, 500, { error: "Internal error" });
      }
    }
  };
}
