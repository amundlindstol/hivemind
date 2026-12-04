/** Per-IP sliding-hour limit plus a global daily cap. In-memory; fine for one instance. */
export class RateLimiter {
  private hits = new Map<string, number[]>();
  private day = new Date().toISOString().slice(0, 10);
  private dayCount = 0;

  constructor(
    private readonly perHour: number,
    private readonly dailyCap: number,
  ) {}

  check(ip: string): { ok: true } | { ok: false; reason: string } {
    const today = new Date().toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.dayCount = 0;
    }
    if (this.dayCount >= this.dailyCap) return { ok: false, reason: "The demo's daily AI budget is used up. The offline planner and rule engine still work." };
    const now = Date.now();
    const list = (this.hits.get(ip) ?? []).filter((t) => now - t < 3_600_000);
    if (list.length >= this.perHour) return { ok: false, reason: "Rate limit reached for this hour. The offline planner and rule engine still work." };
    list.push(now);
    this.hits.set(ip, list);
    this.dayCount++;
    if (this.hits.size > 10_000) this.hits.clear();
    return { ok: true };
  }
}
