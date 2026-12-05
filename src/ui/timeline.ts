/**
 * The run's timeline: the past (solid), the old future after a rewind (hatched),
 * notable events as ticks, sabotage as markers. Click or drag to rewind there.
 */
import type { SimEvent, TimedCommand } from "../sim/types";
import { fmtTime, h } from "./dom";

export interface TimelineData {
  now: number;
  /** Furthest tick known: the old future's end after a rewind, else `now`. */
  end: number;
  events: readonly SimEvent[];
  /** Events of the old future (after a rewind, before a new branch). */
  ghostEvents: readonly SimEvent[];
  commands: readonly TimedCommand[];
  ghostCommands: readonly TimedCommand[];
}

const EVENT_COLORS: Partial<Record<SimEvent["kind"], string>> = {
  safety: "#ff4d4f",
  operator: "#ff5fd2",
  decision: "#b38cff",
  plan: "#f2b705",
  warning: "#ff9f6b",
};
const COMMAND_ICONS: Record<string, string> = { spawnPerson: "#5ce1e6", placeDebris: "#c8a27a", breakMachine: "#ff4d4f" };

export class Timeline {
  readonly el: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly tip: HTMLElement;
  private readonly info: HTMLElement;
  private data: TimelineData | null = null;
  private hoverX: number | null = null;
  private dragging = false;

  constructor(private readonly onSeek: (tick: number) => void) {
    this.canvas = h("canvas.tl-canvas", { "aria-label": "Run timeline. Click to rewind to that moment." }) as HTMLCanvasElement;
    this.tip = h("div.tl-tip");
    this.info = h("span.tl-info.small.muted");
    this.el = h("div.timeline", h("span.tl-label", "⏪"), h("div.tl-track", this.canvas, this.tip), this.info);
    this.el.title = "Timeline: click or drag to rewind. Press play to replay what happened; intervene to start a new branch.";
    const pos = (e: PointerEvent) => {
      const r = this.canvas.getBoundingClientRect();
      return Math.max(0, Math.min(r.width, e.clientX - r.left));
    };
    this.canvas.addEventListener("pointermove", (e) => {
      this.hoverX = pos(e);
      this.draw();
    });
    this.canvas.addEventListener("pointerleave", () => {
      if (this.dragging) return;
      this.hoverX = null;
      this.draw();
    });
    this.canvas.addEventListener("pointerdown", (e) => {
      this.dragging = true;
      this.canvas.setPointerCapture(e.pointerId);
      this.hoverX = pos(e);
      this.draw();
    });
    this.canvas.addEventListener("pointerup", (e) => {
      if (!this.dragging) return;
      this.dragging = false;
      const tick = this.tickAt(pos(e));
      this.hoverX = null;
      this.draw();
      if (tick !== null) this.onSeek(tick);
    });
  }

  /** Info text on the right (the branch state). */
  setInfo(text: string): void {
    if (this.info.textContent !== text) this.info.textContent = text;
  }

  update(data: TimelineData): void {
    this.data = data;
    this.draw();
  }

  private span(): number {
    const d = this.data!;
    return Math.max(600, Math.ceil((d.end + 1) / 300) * 300);
  }

  private tickAt(x: number): number | null {
    if (!this.data) return null;
    const w = this.canvas.getBoundingClientRect().width;
    if (w <= 0) return null;
    return Math.min(this.data.end, Math.round((x / w) * this.span()));
  }

  private draw(): void {
    const d = this.data;
    const c = this.canvas;
    const r = c.getBoundingClientRect();
    if (!d || r.width === 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const W = Math.round(r.width * dpr);
    const H = Math.round(r.height * dpr);
    if (c.width !== W || c.height !== H) {
      c.width = W;
      c.height = H;
    }
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const w = r.width;
    const hgt = r.height;
    const span = this.span();
    const x = (t: number) => (t / span) * w;
    g.clearRect(0, 0, w, hgt);
    const barY = hgt / 2 - 3;
    g.fillStyle = "#11151b";
    g.fillRect(0, barY, w, 6);
    // Old future: hatched.
    if (d.end > d.now) {
      g.fillStyle = "#2a323d";
      g.fillRect(x(d.now), barY, x(d.end) - x(d.now), 6);
      g.strokeStyle = "#3b4654";
      g.lineWidth = 1;
      for (let px = x(d.now); px < x(d.end); px += 5) {
        g.beginPath();
        g.moveTo(px, barY + 6);
        g.lineTo(px + 4, barY);
        g.stroke();
      }
    }
    g.fillStyle = "#4a5666";
    g.fillRect(0, barY, x(d.now), 6);
    // Events above the bar, sabotage below.
    const mark = (events: readonly SimEvent[], alpha: number) => {
      g.globalAlpha = alpha;
      for (const e of events) {
        const col = EVENT_COLORS[e.kind];
        if (!col) continue;
        g.fillStyle = col;
        g.fillRect(Math.round(x(e.tick)) - 1, barY - 7, 2, 6);
      }
      g.globalAlpha = 1;
    };
    const marks = (cmds: readonly TimedCommand[], alpha: number) => {
      g.globalAlpha = alpha;
      for (const cmd of cmds) {
        const col = COMMAND_ICONS[cmd.command.type];
        if (!col) continue;
        const px = x(cmd.tick);
        g.fillStyle = col;
        g.beginPath();
        g.moveTo(px, barY + 7);
        g.lineTo(px - 3.5, barY + 13);
        g.lineTo(px + 3.5, barY + 13);
        g.closePath();
        g.fill();
      }
      g.globalAlpha = 1;
    };
    mark(d.ghostEvents, 0.35);
    marks(d.ghostCommands, 0.35);
    mark(d.events, 1);
    marks(d.commands, 1);
    // Playhead.
    g.fillStyle = "#f2b705";
    g.fillRect(Math.round(x(d.now)) - 1, 2, 2, hgt - 4);

    // Hover: time and the nearest notable event.
    if (this.hoverX !== null) {
      const t = this.tickAt(this.hoverX)!;
      g.fillStyle = "rgba(255,255,255,0.7)";
      g.fillRect(Math.round(x(t)), 2, 1, hgt - 4);
      const all = [...d.events, ...d.ghostEvents].filter((e) => EVENT_COLORS[e.kind]);
      let near: SimEvent | null = null;
      for (const e of all) if (Math.abs(x(e.tick) - this.hoverX) < 5 && (!near || Math.abs(e.tick - t) < Math.abs(near.tick - t))) near = e;
      this.tip.textContent = `${this.dragging ? "Rewind to " : ""}${fmtTime(t)}${near ? ` · ${near.text}` : ""}`;
      this.tip.style.display = "block";
      const tipW = this.tip.offsetWidth;
      this.tip.style.left = `${Math.max(0, Math.min(w - tipW, this.hoverX - tipW / 2))}px`;
    } else {
      this.tip.style.display = "none";
    }
  }
}
