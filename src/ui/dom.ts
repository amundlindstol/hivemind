/** Tiny DOM helper: h("div.cls#id", {attrs}, children...). */
type Child = Node | string | number | null | undefined | false;
type Attrs = Record<string, unknown> & { on?: Record<string, (e: Event) => void> };

export function h<K extends keyof HTMLElementTagNameMap>(tag: string, attrs: Attrs | Child = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const [name, ...rest] = tag.split(/(?=[.#])/);
  const el = document.createElement(name || "div") as HTMLElementTagNameMap[K];
  for (const part of rest) {
    if (part.startsWith(".")) el.classList.add(part.slice(1));
    else if (part.startsWith("#")) el.id = part.slice(1);
  }
  let kids = children;
  if (attrs instanceof Node || typeof attrs !== "object" || attrs === null) kids = [attrs as Child, ...children];
  else {
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "on") for (const [ev, fn] of Object.entries(v as Record<string, (e: Event) => void>)) el.addEventListener(ev, fn);
      else if (k === "class") el.className = String(v);
      else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
      else if (typeof v === "boolean") {
        if (v) el.setAttribute(k, "");
      } else if (v !== undefined && v !== null) el.setAttribute(k, String(v));
    }
  }
  for (const c of kids) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

export function clear(el: Element): void {
  while (el.firstChild) el.removeChild(el.firstChild);
}

/** Replace children only if the rendered key changed (cheap diffing). */
export function renderIf(el: HTMLElement & { _key?: string }, key: string, build: () => Node[]): void {
  if (el._key === key) return;
  el._key = key;
  clear(el);
  el.append(...build());
}

export const fmtTime = (ticks: number): string => {
  const s = Math.floor(ticks / 10);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};
