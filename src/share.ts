/**
 * Shareable links: a recording, deflated and base64url-encoded into the URL hash
 * (`#run=...`). Opening the link replays the run exactly; nothing is stored on a server.
 */
import { type Recording, parseRecording } from "./recording";

async function pipe(bytes: Uint8Array<ArrayBuffer>, stream: CompressionStream | DecompressionStream): Promise<Uint8Array<ArrayBuffer>> {
  const out = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

function toBase64Url(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  const b = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

/** The hash fragment (without '#') for a recording. */
export async function encodeRun(rec: Recording): Promise<string> {
  const json = new TextEncoder().encode(JSON.stringify(rec));
  return `run=${toBase64Url(await pipe(json, new CompressionStream("deflate-raw")))}`;
}

/** A recording from a location hash like '#run=...', or null if there is none. Throws on a broken link. */
export async function decodeRun(hash: string): Promise<Recording | null> {
  const m = /(?:^#?|&)run=([A-Za-z0-9_-]+)/.exec(hash);
  if (!m) return null;
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = await pipe(fromBase64Url(m[1]!), new DecompressionStream("deflate-raw"));
  } catch {
    throw new Error("This shared link is damaged (it may have been cut off).");
  }
  return parseRecording(JSON.parse(new TextDecoder().decode(bytes)));
}
