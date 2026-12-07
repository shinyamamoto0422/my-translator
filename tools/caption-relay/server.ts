/**
 * Caption relay — share MyTranslator's live captions with teammates.
 *
 * - Push port (127.0.0.1:4317, never tunneled): the app POSTs /push with the
 *   latest rows. Rows are merged by id, so late joiners get the full history.
 * - View port (127.0.0.1:4318, tunneled by start.sh): GET /?k=KEY serves the
 *   viewer page, GET /state?k=KEY returns the latest snapshot (the viewer polls
 *   it), GET /events?k=KEY streams snapshots (Server-Sent Events, local use).
 *
 * The engine cuts speech into short fragments, and its translations are paired
 * with fragments first-in-first-out, so they can drift. The relay therefore
 * groups consecutive fragments from one speaker into a turn, and once a turn
 * is closed asks Claude for a natural Japanese translation of the whole turn
 * plus a one-line gist. Without Anthropic credentials the merged turns are
 * still shown, with the engine's own translation.
 *
 * Run: RELAY_KEY=... bun tools/caption-relay/server.ts   (start.sh does this)
 * Env: CAPTION_MODEL (default claude-opus-5-5), CAPTION_REFINE=0 to turn the
 *      Claude layer off.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";

type Row = { id: number; speaker: string | null; src: string; tgt: string; pending: boolean };
type Provisional = { speaker: string | null; text: string } | null;
type Push = { names?: Record<string, string>; rows?: Row[]; provisional?: Provisional };
type Refined = { src: string; ja: string; gist: string };
type Turn = {
  key: number;
  speaker: string | null;
  src: string;
  tgt: string;
  closed: boolean;
  state: "open" | "waiting" | "refining" | "done" | "raw";
  ja: string;
  gist: string;
};

const PUSH_PORT = 4317;
const VIEW_PORT = 4318;
const MAX_ROWS = 2000;
/** A pause this long (ms) between fragments, or this long since the last one, ends a turn. */
const GAP_MS = 4000;
/** Split a long monologue after a sentence end once the turn has this many characters. */
const MAX_TURN_CHARS = 420;
const CONTEXT_TURNS = 4;
const MODEL = process.env.CAPTION_MODEL || "claude-opus-5-5";

const key = process.env.RELAY_KEY ?? "";
if (key.length < 16) {
  console.error("RELAY_KEY (16+ chars) is required");
  process.exit(1);
}

const viewerHtml = readFileSync(join(import.meta.dir, "viewer.html"), "utf8");

const rows = new Map<number, Row>();
let names: Record<string, string> = {};
let provisional: Provisional = null;
const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
const enc = new TextEncoder();

// ---------- Glossary from the app's own settings (custom_context only) ----------

function loadGlossary(): string {
  try {
    const path = join(homedir(), "Library/Application Support/com.personal.translator/settings.json");
    const s = JSON.parse(readFileSync(path, "utf8")) as { custom_context?: Record<string, unknown> };
    const c = s.custom_context ?? {};
    const parts: string[] = [];
    if (typeof c.text === "string" && c.text) parts.push(`Background:\n${c.text}`);
    if (Array.isArray(c.general)) {
      const g = c.general
        .filter((p): p is { key: string; value: string } => typeof p?.key === "string" && typeof p?.value === "string")
        .map((p) => `- ${p.key}: ${p.value}`);
      if (g.length) parts.push(`Meeting:\n${g.join("\n")}`);
    }
    if (Array.isArray(c.translation_terms)) {
      const t = c.translation_terms
        .filter((p): p is { source: string; target: string } => typeof p?.source === "string" && typeof p?.target === "string")
        .map((p) => `- ${p.source} → ${p.target}`);
      if (t.length) parts.push(`Preferred translations:\n${t.join("\n")}`);
    }
    if (Array.isArray(c.terms)) {
      const t = c.terms.filter((x): x is string => typeof x === "string");
      if (t.length) parts.push(`Terms that may be misheard by speech recognition:\n${t.join(", ")}`);
    }
    return parts.join("\n\n");
  } catch {
    return "";
  }
}

const glossary = loadGlossary();

// ---------- Claude refinement ----------

const client = process.env.CAPTION_REFINE === "0" ? null : new Anthropic();
const refined = new Map<number, Refined>(); // by turn key
const inFlight = new Set<number>();
const failed = new Map<number, string>(); // turn key -> src that failed, so it is not retried in a loop
const queue: number[] = [];
let working = false;
let refineDisabled = client === null;

const RefinedSchema = z.object({
  ja: z.string().describe("Natural Japanese translation of the whole turn"),
  gist: z.string().describe("One short Japanese line with the point of the turn; empty for greetings and fillers"),
});

const SYSTEM = [
  "You turn live English meeting captions into Japanese for Japanese teammates who follow the meeting by reading.",
  "Each request gives one speaker's turn, assembled from speech-recognition fragments, and the turns just before it.",
  "Translate the turn as one coherent utterance into natural, polite Japanese (です・ます), the way an interpreter would say it.",
  "Fix obvious speech-recognition errors using the context and the glossary; do not add facts that were not said.",
  "Keep product names, model numbers and company names as written in the glossary.",
  "For gist, write one short Japanese line with what the speaker is asking, proposing or stating; leave it empty for greetings, thanks and fillers.",
  glossary ? `\n${glossary}` : "",
].join("\n");

function displayName(id: string | null): string {
  if (id == null) return "Unknown";
  return names[id] || `Speaker ${id}`;
}

async function refineTurn(turn: Turn, context: Turn[]): Promise<void> {
  if (!client) return;
  const ctx = context
    .map((t) => `${displayName(t.speaker)}: ${t.src}${refined.get(t.key)?.ja ? `\n  (訳) ${refined.get(t.key)!.ja}` : ""}`)
    .join("\n");
  const prompt = `${ctx ? `Earlier turns:\n${ctx}\n\n` : ""}Turn to translate — ${displayName(turn.speaker)}:\n${turn.src}`;
  const res = await client.beta.messages.parse({
    model: MODEL,
    max_tokens: 2000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low", format: betaZodOutputFormat(RefinedSchema) },
    system: [{ type: "text", text: SYSTEM, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: prompt }],
  });
  if (res.stop_reason === "refusal" || !res.parsed_output) throw new Error(`no output (${res.stop_reason})`);
  refined.set(turn.key, { src: turn.src, ja: res.parsed_output.ja, gist: res.parsed_output.gist });
}

async function pump(): Promise<void> {
  if (working) return;
  working = true;
  try {
    while (queue.length) {
      const k = queue.shift()!;
      const turns = buildTurns();
      const idx = turns.findIndex((t) => t.key === k);
      if (idx < 0) continue;
      const turn = turns[idx];
      inFlight.add(k);
      broadcast();
      try {
        await refineTurn(turn, turns.slice(Math.max(0, idx - CONTEXT_TURNS), idx));
        failed.delete(k);
      } catch (e) {
        failed.set(k, turn.src);
        if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
          refineDisabled = true;
          queue.length = 0;
          console.error("[relay] Claude の認証に失敗したため、まとめ直しを止めます（字幕はそのまま流れます）");
        } else if (e instanceof Anthropic.APIError) {
          console.error(`[relay] Claude API error ${e.status}: ${e.message}`);
        } else {
          console.error(`[relay] refine failed: ${(e as Error).message}`);
        }
      } finally {
        inFlight.delete(k);
        broadcast();
      }
    }
  } finally {
    working = false;
  }
}

// ---------- Turns ----------

function buildTurns(now = Date.now()): Turn[] {
  const list = [...rows.values()].sort((a, b) => a.id - b.id);
  const turns: Turn[] = [];
  let cur: Turn | null = null;
  let lastId = 0;
  const push = () => {
    if (cur && (cur.src || cur.tgt)) turns.push(cur);
  };
  for (const r of list) {
    // A translation that arrived without a fragment belongs to the turn in progress.
    if (!r.src && r.speaker == null) {
      if (cur) cur.tgt = joinText(cur.tgt, r.tgt);
      continue;
    }
    const speaker = r.speaker ?? cur?.speaker ?? null;
    const startNew =
      !cur ||
      speaker !== cur.speaker ||
      r.id - lastId > GAP_MS ||
      (cur.src.length >= MAX_TURN_CHARS && /[.?!]["')\]]?$/.test(cur.src.trim()));
    if (startNew) {
      if (cur) cur.closed = true;
      push();
      cur = { key: r.id, speaker, src: "", tgt: "", closed: false, state: "open", ja: "", gist: "" };
    }
    cur!.src = joinText(cur!.src, r.src);
    cur!.tgt = joinText(cur!.tgt, r.tgt);
    lastId = r.id;
  }
  if (cur) {
    if (now - lastId > GAP_MS) cur.closed = true;
    push();
  }
  for (const t of turns) {
    const r = refined.get(t.key);
    if (r && r.src === t.src) {
      t.state = "done";
      t.ja = r.ja;
      t.gist = r.gist;
    } else if (inFlight.has(t.key)) {
      t.state = "refining";
      if (r) t.ja = r.ja; // older version while the longer one is redone
    } else if (refineDisabled || failed.get(t.key) === t.src || !t.src) {
      t.state = "raw";
    } else if (t.closed) {
      t.state = "waiting";
    }
  }
  return turns;
}

function joinText(a: string, b: string): string {
  if (!b) return a;
  if (!a) return b;
  // Japanese has no spaces between fragments; English does.
  return /[　-鿿＀-￯]$/.test(a) || /^[　-鿿＀-￯]/.test(b) ? a + b : `${a} ${b}`;
}

function scheduleRefinement(turns: Turn[]): void {
  if (refineDisabled) return;
  for (const t of turns) {
    if (t.state === "waiting" && !queue.includes(t.key)) queue.push(t.key);
  }
  if (queue.length) void pump();
}

// ---------- Broadcast ----------

function snapshot(): string {
  const turns = buildTurns();
  return JSON.stringify({
    names,
    turns: turns.slice(-300).map(({ key, speaker, src, tgt, state, ja, gist }) => ({ key, speaker, src, tgt, state, ja, gist })),
    provisional,
    refine: !refineDisabled,
  });
}

function broadcast(): void {
  const msg = enc.encode(`data: ${snapshot()}\n\n`);
  for (const c of clients) {
    try {
      c.enqueue(msg);
    } catch {
      clients.delete(c);
    }
  }
}

function tick(): void {
  scheduleRefinement(buildTurns());
}
// Turns also close by silence, so look again even when nothing is pushed.
setInterval(() => {
  tick();
  broadcast();
}, 1500);

function isRow(r: unknown): r is Row {
  if (typeof r !== "object" || r === null) return false;
  const o = r as Record<string, unknown>;
  return typeof o.id === "number" && typeof o.src === "string" && typeof o.tgt === "string";
}

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

Bun.serve({
  hostname: "127.0.0.1",
  port: PUSH_PORT,
  async fetch(req) {
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    const url = new URL(req.url);
    if (req.method !== "POST" || url.pathname !== "/push") {
      return new Response("not found", { status: 404, headers: cors });
    }
    let body: Push;
    try {
      body = (await req.json()) as Push;
    } catch {
      return new Response("bad json", { status: 400, headers: cors });
    }
    if (body.names && typeof body.names === "object") names = body.names;
    for (const r of body.rows ?? []) {
      if (isRow(r)) rows.set(r.id, { ...r, speaker: r.speaker == null ? null : String(r.speaker) });
    }
    while (rows.size > MAX_ROWS) {
      const oldest = Math.min(...rows.keys());
      rows.delete(oldest);
    }
    provisional =
      body.provisional && typeof body.provisional.text === "string"
        ? { speaker: body.provisional.speaker == null ? null : String(body.provisional.speaker), text: body.provisional.text }
        : null;
    tick();
    broadcast();
    return new Response("ok", { headers: cors });
  },
});

Bun.serve({
  hostname: "127.0.0.1",
  port: VIEW_PORT,
  idleTimeout: 0,
  fetch(req) {
    const url = new URL(req.url);
    if (url.searchParams.get("k") !== key) return new Response("forbidden", { status: 403 });
    if (url.pathname === "/") {
      return new Response(viewerHtml, {
        headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
      });
    }
    // Polled by the viewer: Cloudflare quick tunnels hold back Server-Sent Events.
    if (url.pathname === "/state") {
      return new Response(snapshot(), {
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    if (url.pathname === "/events") {
      let ctrl: ReadableStreamDefaultController<Uint8Array>;
      let ping: ReturnType<typeof setInterval>;
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          ctrl = c;
          clients.add(c);
          c.enqueue(enc.encode(`data: ${snapshot()}\n\n`));
          ping = setInterval(() => {
            try {
              c.enqueue(enc.encode(": ping\n\n"));
            } catch {
              clearInterval(ping);
            }
          }, 15000);
        },
        cancel() {
          clearInterval(ping);
          clients.delete(ctrl);
        },
      });
      return new Response(stream, {
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" },
      });
    }
    return new Response("not found", { status: 404 });
  },
});

console.log(
  `[relay] push on 127.0.0.1:${PUSH_PORT}, view on 127.0.0.1:${VIEW_PORT}` +
    (refineDisabled ? " (Claude のまとめ直し: off)" : ` (Claude のまとめ直し: ${MODEL})`),
);
