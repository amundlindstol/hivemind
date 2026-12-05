import { type AddressInfo } from "node:net";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHandler } from "../server/app";
import { config } from "../server/config";
import { RateLimiter } from "../server/rateLimit";

let server: Server;
let base = "";

beforeAll(async () => {
  // These tests never reach a model: no keys, so AI endpoints must answer 503 before any upstream call.
  config.anthropicKey = "";
  config.typesafeKey = "";
  server = createServer(createHandler(new RateLimiter(2, 100)));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

describe("API server", () => {
  it("reports which engines are configured", async () => {
    const r = await fetch(`${base}/api/health`);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ claude: false, jev: false });
  });

  it("rejects malformed and invalid requests before anything else", async () => {
    expect((await post("/api/plan", "{nope")).status).toBe(400);
    expect((await post("/api/plan", { prompt: 42 })).status).toBe(400);
    expect((await post("/api/decide", { provider: "gpt" })).status).toBe(400);
    expect((await post("/api/plan", "x".repeat(70_000))).status).toBe(413);
    expect((await fetch(`${base}/api/plan`)).status).toBe(405);
    expect((await post("/api/nothing", {})).status).toBe(404);
    expect((await post("/api/explain", { machineId: "T1", facts: [] })).status).toBe(400);
    expect((await post("/api/explain", { machineId: "T1", facts: ["x".repeat(600)] })).status).toBe(400);
    expect((await post("/api/explain", { machineId: "T1", facts: ["T1 is parked."] })).status).toBe(503);
    expect((await post("/api/report", { facts: [] })).status).toBe(400);
    expect((await post("/api/report", { facts: Array(81).fill("x") })).status).toBe(400);
    expect((await post("/api/report", { facts: ["Tonnes delivered in total: 240 t."] })).status).toBe(503);
    expect((await post("/api/ask", { question: "?", facts: ["x"] })).status).toBe(400);
    expect((await post("/api/ask", { question: "What happened?", facts: Array(261).fill("x") })).status).toBe(400);
    expect((await post("/api/ask", { question: "What happened?", facts: ["Tonnes delivered in total: 240 t."] })).status).toBe(503);
  });

  it("answers bad paths with 400, not a crash", async () => {
    expect((await fetch(`${base}/%E0%A4%A`)).status).toBe(400);
  });
});

describe("rate limiter", () => {
  it("limits per IP per hour and caps the whole server per day", () => {
    const l = new RateLimiter(2, 3);
    expect(l.check("a").ok).toBe(true);
    expect(l.check("a").ok).toBe(true);
    expect(l.check("a").ok).toBe(false);
    expect(l.check("b").ok).toBe(true);
    const capped = l.check("c");
    expect(capped.ok).toBe(false);
  });
});
