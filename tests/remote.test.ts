/**
 * The browser calls Anthropic itself with the visitor's pasted key. These tests point the
 * SDK at a fake Anthropic API on a local port and check what goes over the wire.
 */
import { type AddressInfo } from "node:net";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AiHost } from "../src/ai/host";
import { checkAnthropicKey, decideWithClaude } from "../src/ai/remote/claude";
import { RemoteError } from "../src/ai/remote/requests";
import { Simulation } from "../src/sim/simulation";

const GOOD = "sk-ant-good";
let server: Server;
const seen: Array<{ path: string; headers: IncomingHttpHeaders }> = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push({ path: req.url ?? "", headers: req.headers });
    const auth = String(req.headers["x-api-key"] ?? req.headers.authorization ?? "");
    res.setHeader("content-type", "application/json");
    if (!auth.includes(GOOD)) {
      res.writeHead(401);
      res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
      return;
    }
    if (req.url?.startsWith("/v1/models")) {
      res.end(JSON.stringify({ data: [{ id: "claude-haiku-5-5", type: "model", display_name: "Haiku", created_at: "2026-01-01T00:00:00Z" }], has_more: false, first_id: null, last_id: null }));
      return;
    }
    res.end(
      JSON.stringify({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-haiku-5-5",
        content: [{ type: "text", text: JSON.stringify({ choice: "wait", confidence: 0.8, rationale: "A person is close." }) }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1000, output_tokens: 100 },
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  delete process.env.ANTHROPIC_BASE_URL;
  return new Promise<void>((r) => server.close(() => r()));
});

const DECIDE = {
  provider: "claude" as const,
  kind: "hazard_response" as const,
  question: "A person is near the road. What now?",
  briefing: "test",
  options: ["wait", "reroute", "request_operator"],
  context: { distance_m: 12 },
};

describe("calling Anthropic from the browser", () => {
  it("opts in to direct browser access and sends the pasted key", async () => {
    seen.length = 0;
    const out = await decideWithClaude(DECIDE, GOOD);
    expect(out.choice).toBe("wait");
    expect(out.usage.costUsd).toBeCloseTo((1000 * 0.1 + 100 * 0.5) / 1e6);
    const call = seen.find((s) => s.path.startsWith("/v1/messages"))!;
    expect(call.headers["anthropic-dangerous-direct-browser-access"]).toBe("true");
    expect(String(call.headers["x-api-key"] ?? call.headers.authorization)).toContain(GOOD);
  });

  it("checks a key with a free call and says plainly when it is refused", async () => {
    await expect(checkAnthropicKey(GOOD)).resolves.toBeUndefined();
    await expect(checkAnthropicKey("sk-ant-bad")).rejects.toThrow(RemoteError);
    await expect(checkAnthropicKey("sk-ant-bad")).rejects.toThrow("didn't accept");
  });

  it("turns Claude on for the tab only with a good key, and off again", async () => {
    const host = new AiHost(new Simulation({ seed: 1 }));
    expect(host.health.claude).toBe(false);
    await expect(host.useOwnKeys("sk-ant-bad", "", 30)).rejects.toThrow("didn't accept");
    expect(host.health.claude).toBe(false);
    await host.useOwnKeys(GOOD, "", 30);
    expect(host.health.claude).toBe(true);
    expect(host.ownKeys!.expiresAt - Date.now()).toBeGreaterThan(29 * 60_000);
    const r = await host.askRemote("claude", { id: "d1", tick: 0, machineId: "T1", ...DECIDE, subject: null, status: "pending" } as never);
    expect(r.decision.choice).toBe("wait");
    host.forgetOwnKeys();
    expect(host.health.claude).toBe(false);
    await expect(host.askRemote("claude", { id: "d2", tick: 0, machineId: "T1", ...DECIDE, subject: null, status: "pending" } as never)).rejects.toThrow("no Anthropic key");
  });
});
