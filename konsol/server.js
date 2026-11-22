// Nakata Konsol: PC'deki tmux pencerelerini telefondan izle ve yönet.
// Yalnız 127.0.0.1'e bağlanır; tailnet'e `tailscale serve` ile açılır. Kimlik, serve'ün eklediği
// Tailscale-User-Login başlığından okunur; sahibi değilse 403.
const PORT = Number(process.env.KONSOL_PORT || 7788);
const OWNER = process.env.KONSOL_OWNER || "ataknakbaba@gmail.com";
const TMUX = Bun.which("tmux") || "/opt/homebrew/bin/tmux";
const TARGET_RE = /^[A-Za-z0-9_.-]+:\d+$/;
const KEYS = new Set(["Enter", "Escape", "C-c", "Up", "Down", "Tab", "BSpace"]);
const DIR = import.meta.dir;

// ---- Sohbet: PC'deki nakata'nın kendisi (desktop ile aynı session'lar) ----
import { createHash } from "node:crypto";
import { readdir, realpath, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import {
  defaultBotsDir,
  deleteBotInDir,
  forgetBotLessonInDir,
  listBotsInDir,
  loadBotFromDir,
  resolveBotChatArgs,
  saveBotInDir,
  teachBotInDir,
} from "./bots.js";
const HOME = process.env.HOME || "";
const NAKATA = Bun.which("nakata") || `${HOME}/.local/bin/nakata`;
// Ağdan yalnız session transcript'leri okunabilir: kökler realpath ile sabitlenir.
const SESSION_ROOTS = await Promise.all(
  [`${HOME}/.nakata/projects`, `${HOME}/.svelka/projects`].map((r) => realpath(r).catch(() => r)),
);
const MODES = new Set(["chat", "default", "acceptEdits", "plan", "bypassPermissions"]);
const MAX_SESSION_BYTES = 8 * 1024 * 1024;
const runs = new Map(); // runId -> canlı turn'ün nakata süreci

// ---- HTTP response compression & ETag caching helpers ----
function computeEtag(buf) {
  return `"${createHash("sha256").update(buf).digest("base64url").slice(0, 16)}"`;
}

function respondCompressed(req, rawBuf, { contentType, status = 200, cacheControl = "no-cache", etag = null, preBr = null, preGz = null } = {}) {
  const tag = etag || (status === 200 && req?.method === "GET" ? computeEtag(rawBuf) : null);
  if (tag && req?.headers?.get("if-none-match") === tag) {
    return new Response(null, {
      status: 304,
      headers: { ETag: tag, "Cache-Control": cacheControl, Vary: "Accept-Encoding" },
    });
  }
  const ae = req?.headers?.get("accept-encoding") || "";
  let body = rawBuf;
  let enc = null;
  if (rawBuf.byteLength >= 256) {
    if (ae.includes("br")) {
      body = preBr || brotliCompressSync(rawBuf, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } });
      enc = "br";
    } else if (ae.includes("gzip")) {
      body = preGz || gzipSync(rawBuf, { level: 6 });
      enc = "gzip";
    }
  }
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": cacheControl,
    Vary: "Accept-Encoding",
  };
  if (tag) headers.ETag = tag;
  if (enc) headers["Content-Encoding"] = enc;
  return new Response(body, { status, headers });
}

const json = (data, status = 200, req = null, cacheControl = "no-store") => {
  const raw = Buffer.from(JSON.stringify(data));
  if (req) return respondCompressed(req, raw, { contentType: "application/json; charset=utf-8", status, cacheControl });
  return new Response(raw, { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": cacheControl } });
};

// ---- mtime-validated in-memory static file cache (instant updates + pre-compressed br/gz + 304) ----
const staticFileCache = new Map();
const STATIC_MIME = {
  "app.html": "text/html; charset=utf-8",
  "panel.html": "text/html; charset=utf-8",
  "manifest.json": "application/manifest+json; charset=utf-8",
  "icon-192.png": "image/png",
  "icon-512.png": "image/png",
};
const STATIC_COMPRESSIBLE = new Set(["app.html", "panel.html", "manifest.json"]);

async function serveStaticFile(req, filename, immutable = false) {
  const full = `${DIR}/${filename}`;
  const st = await stat(full).catch(() => null);
  if (!st || !st.isFile()) return new Response("not found", { status: 404 });
  let entry = staticFileCache.get(filename);
  if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
    const raw = Buffer.from(await Bun.file(full).arrayBuffer());
    const compressible = STATIC_COMPRESSIBLE.has(filename) && raw.byteLength >= 256;
    entry = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      raw,
      etag: computeEtag(raw),
      br: compressible ? brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 9 } }) : null,
      gz: compressible ? gzipSync(raw, { level: 9 }) : null,
    };
    staticFileCache.set(filename, entry);
  }
  const cacheControl = immutable ? "public, max-age=31536000, immutable" : "no-cache, must-revalidate";
  return respondCompressed(req, entry.raw, {
    contentType: STATIC_MIME[filename] || "application/octet-stream",
    cacheControl,
    etag: entry.etag,
    preBr: entry.br,
    preGz: entry.gz,
  });
}

// Sohbet HOME altındaki bir klasörde koşar (session listesi klasör başınadır).
const workspaceCache = new Map();
async function workspace(cwd) {
  const key = cwd || HOME;
  const cached = workspaceCache.get(key);
  if (cached && Date.now() - cached.at < 30000) return cached.dir;
  const dir = await realpath(key).catch(() => null);
  if (!dir || (dir !== HOME && !dir.startsWith(`${HOME}/`))) return null;
  const s = await stat(dir).catch(() => null);
  const res = s?.isDirectory() ? dir : null;
  if (res) {
    if (workspaceCache.size > 256) workspaceCache.clear();
    workspaceCache.set(key, { dir: res, at: Date.now() });
  }
  return res;
}

// Per-file metadata & first-line title cache keyed by path + mtimeMs (eliminates 200 sequential reads!)
const sessionFileCache = new Map();
const sessionsListCache = new Map(); // dir -> { rootMtimes, at, items }
const SESSION_LIST_TTL_MS = 3000;

async function firstUserLine(path) {
  const head = await Bun.file(path).slice(0, 16384).text().catch(() => "");
  let start = 0;
  let nl;
  while (start < head.length) {
    nl = head.indexOf("\n", start);
    const line = nl >= 0 ? head.slice(start, nl) : head.slice(start);
    start = nl >= 0 ? nl + 1 : head.length;
    if (!line.includes('"user"')) continue;
    try {
      const d = JSON.parse(line);
      if (d.type === "user") return String(d.content ?? "").split("\n")[0].slice(0, 120);
    } catch {}
  }
  return "";
}

async function listSessions(dir) {
  const enc = Buffer.from(dir, "utf8").toString("base64url");
  const pdirs = SESSION_ROOTS.map((root) => `${root}/${enc}`);
  const dirStats = await Promise.all(pdirs.map((d) => stat(d).catch(() => null)));
  const rootMtimes = dirStats.map((s) => (s ? s.mtimeMs : 0)).join(":");
  const cachedList = sessionsListCache.get(dir);
  if (cachedList && cachedList.rootMtimes === rootMtimes && Date.now() - cachedList.at < SESSION_LIST_TTL_MS) {
    return cachedList.items;
  }

  const byId = new Map();
  const rootEntries = await Promise.all(
    pdirs.map((pdir, idx) => (dirStats[idx] ? readdir(pdir).catch(() => []) : Promise.resolve([]))),
  );

  // Parallel stat with bounded batches (instead of sequential await loop!)
  const candidates = [];
  for (let r = 0; r < pdirs.length; r++) {
    const pdir = pdirs[r];
    for (const name of rootEntries[r]) {
      if (name.endsWith(".jsonl")) {
        candidates.push({ pdir, name, id: name.slice(0, -6), path: `${pdir}/${name}` });
      }
    }
  }
  const STAT_BATCH = 32;
  for (let i = 0; i < candidates.length; i += STAT_BATCH) {
    const batch = candidates.slice(i, i + STAT_BATCH);
    const stats = await Promise.all(batch.map((c) => stat(c.path).catch(() => null)));
    for (let j = 0; j < batch.length; j++) {
      const st = stats[j];
      if (!st) continue;
      const c = batch[j];
      const prev = byId.get(c.id);
      if (!prev || st.mtimeMs > prev.mtimeMs) {
        byId.set(c.id, { id: c.id, path: c.path, mtimeMs: st.mtimeMs, meta: `${c.pdir}/${c.id}.meta.json` });
      }
    }
  }

  const sorted = [...byId.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
  // Hydrate top candidates in parallel batches with mtime-keyed cache
  const out = [];
  const META_BATCH = 24;
  for (let i = 0; i < sorted.length && out.length < 100; i += META_BATCH) {
    const batch = sorted.slice(i, i + META_BATCH);
    const hydrated = await Promise.all(
      batch.map(async (s) => {
        const metaSt = await stat(s.meta).catch(() => null);
        const metaMtime = metaSt ? metaSt.mtimeMs : 0;
        const hit = sessionFileCache.get(s.path);
        if (hit && hit.mtimeMs === s.mtimeMs && hit.metaMtime === metaMtime) {
          return hit.archived ? null : { id: s.id, path: s.path, title: hit.title, mtimeMs: s.mtimeMs };
        }
        const meta = metaSt ? await Bun.file(s.meta).json().catch(() => null) : null;
        const archived = Boolean(meta?.archivedAt);
        const title = archived ? "" : await firstUserLine(s.path);
        if (sessionFileCache.size > 2000) sessionFileCache.clear();
        sessionFileCache.set(s.path, { mtimeMs: s.mtimeMs, metaMtime, archived, title });
        return archived ? null : { id: s.id, path: s.path, title, mtimeMs: s.mtimeMs };
      }),
    );
    for (const item of hydrated) {
      if (item && out.length < 100) out.push(item);
    }
  }
  sessionsListCache.set(dir, { rootMtimes, at: Date.now(), items: out });
  return out;
}

// Desktop'ın capture_shell_env'i gibi: launchd'nin çıplak ortamı yerine kullanıcının
// login shell ortamı (PATH, MCP sunucularının ihtiyaçları). Single-flight + arka planda ısınır.
let shellEnvCache = null;
let shellEnvPromise = null;
async function shellEnv() {
  if (shellEnvCache) return shellEnvCache;
  if (shellEnvPromise) return shellEnvPromise;
  shellEnvPromise = (async () => {
    const env = {};
    try {
      const p = Bun.spawn(["/bin/zsh", "-lic", "env"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
      const timer = setTimeout(() => p.kill(), 10000);
      const out = await new Response(p.stdout).text();
      clearTimeout(timer);
      for (const line of out.split("\n")) {
        const i = line.indexOf("=");
        if (i > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(line.slice(0, i))) env[line.slice(0, i)] = line.slice(i + 1);
      }
    } catch {}
    shellEnvCache = env.PATH ? env : { ...process.env };
    return shellEnvCache;
  })();
  return shellEnvPromise;
}

async function readSession(path) {
  const real = await realpath(String(path || "")).catch(() => null);
  if (!real || !real.endsWith(".jsonl") || !SESSION_ROOTS.some((r) => real.startsWith(`${r}/`))) return null;
  if ((await stat(real)).size > MAX_SESSION_BYTES) throw new Error("session çok büyük");
  const out = [];
  for (const line of (await Bun.file(real).text()).split("\n")) {
    if (!line.trim()) continue;
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    if (d.type === "user" || d.type === "assistant") out.push({ role: d.type, text: String(d.content ?? "") });
    else if (d.type === "tool_result") {
      out.push({ role: "tool", tool: d.toolName || "", isError: !!d.isError, text: String(d.content ?? "").slice(0, 2000) });
    }
  }
  return out;
}

// ---- Botlar: desktop ile AYNI ~/.nakata/bots/<ad>.json (ve eski .md) dosyaları.
// Model, persona, aktif dersler ve tool kısıtları (rules.never) uygulanır. ----
const BOTS_DIR = defaultBotsDir(HOME);

async function chat(body, deps = {}) {
  const botsDir = deps.botsDir || BOTS_DIR;
  const nakataBin = deps.nakataBin || NAKATA;
  const prompt = typeof body?.prompt === "string" ? body.prompt : "";
  if (!prompt.trim() || prompt.length > 20000) return json({ error: "mesaj geçersiz" }, 400);
  const mode = MODES.has(body.mode) ? body.mode : "chat";
  const sessionId = typeof body.sessionId === "string" && /^[A-Za-z0-9-]{8,64}$/.test(body.sessionId) ? body.sessionId : null;
  let model = typeof body.model === "string" && /^[A-Za-z0-9._:/-]{1,80}$/.test(body.model) ? body.model : null;

  // Bot seçiliyse model + persona + dersler + tool kısıtlarını uygula.
  let bot = null;
  if (body.bot) {
    bot = loadBotFromDir(body.bot, botsDir);
    if (!bot) return json({ error: "bot yok" }, 404);
    if (bot.model && !model) model = bot.model;
  }

  let dir = body.cwd ? await workspace(body.cwd) : null;
  if (body.cwd && !dir) return json({ error: "klasör geçersiz" }, 400);
  if (!dir && bot?.cwd) dir = await workspace(bot.cwd);
  if (!dir) dir = await workspace(null);
  if (!dir) return json({ error: "klasör geçersiz" }, 400);

  const runId = crypto.randomUUID();
  const spawnArgs = resolveBotChatArgs({ mode, sessionId, model, bot });
  // When an explicit custom binary/env is injected (or shell env already has full user PATH), avoid 1s zsh -lic cold stall
  const spawnEnv = deps.env
    ? deps.env
    : (deps.nakataBin && deps.nakataBin !== NAKATA ? { ...process.env } : await shellEnv());
  const proc = Bun.spawn([nakataBin, ...spawnArgs], {
    cwd: dir, env: spawnEnv, stdin: "pipe", stdout: "pipe", stderr: "ignore",
  });
  runs.set(runId, proc);
  proc.stdin.write(`${JSON.stringify({ type: "user", content: prompt })}\n`);
  proc.stdin.flush();

  const enc = new TextEncoder();
  let ping;
  const stream = new ReadableStream({
    async start(controller) {
      const push = (s) => { try { controller.enqueue(enc.encode(s)); } catch {} };
      const send = (ev) => push(`data: ${JSON.stringify(ev)}\n\n`);
      // Uzun model beklemesinde proxy/istemci bağlantıyı düşürmesin.
      ping = setInterval(() => push(": ping\n\n"), 15000);
      send({ type: "run", runId });
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of proc.stdout) {
        buf += dec.decode(chunk, { stream: true });
        let start = 0;
        let i;
        while ((i = buf.indexOf("\n", start)) >= 0) {
          const line = buf.slice(start, i).trim();
          start = i + 1;
          if (!line) continue;
          let ev;
          try { ev = JSON.parse(line); } catch { continue; }
          send(ev);
          // Sonuçta stdin'i kapat: CLI bu turn'den sonra çıkar.
          if (ev.type === "result") {
            sessionsListCache.delete(dir);
            try { proc.stdin.end(); } catch {}
          }
        }
        if (start > 0) buf = buf.slice(start);
      }
      await proc.exited;
      clearInterval(ping);
      runs.delete(runId);
      send({ type: "end" });
      try { controller.close(); } catch {}
    },
    cancel() {
      clearInterval(ping);
      proc.kill();
      runs.delete(runId);
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" },
  });
}

// Müzik tanıma: telefonun kaydettiği klip, desktop'ın kullandığı Shazam yardımcısıyla
// (shazamio, API anahtarı yok) PC'de tanınır. ffmpeg'i bulsun diye shell ortamıyla koşar.
const MUSIC_PY = `${HOME}/.nakata/music-venv/bin/python`;
const MUSIC_SCRIPT = `${HOME}/.nakata/music/identify.py`;
async function identifyMusic(body) {
  const b64 = typeof body?.audioB64 === "string" ? body.audioB64 : "";
  if (!b64 || b64.length > 8 * 1024 * 1024) return json({ error: "ses verisi geçersiz" }, 400);
  if (!(await Bun.file(MUSIC_PY).exists()) || !(await Bun.file(MUSIC_SCRIPT).exists())) {
    return json({ error: "müzik tanıma bu PC'de kurulu değil" }, 503);
  }
  const ext = body.ext === "webm" ? "webm" : "mp4";
  const tmp = `${tmpdir()}/konsol-music-${crypto.randomUUID()}.${ext}`;
  await Bun.write(tmp, Buffer.from(b64, "base64"));
  try {
    const p = Bun.spawn([MUSIC_PY, MUSIC_SCRIPT, tmp], { env: await shellEnv(), stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => p.kill(), 60000);
    const out = await new Response(p.stdout).text();
    clearTimeout(timer);
    const line = out.trim().split("\n").filter((l) => l.trim().startsWith("{")).pop();
    return json(line ? JSON.parse(line) : { ok: false, error: "sonuç yok" });
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

// Canlı turn'e yazılan tek satır: soru cevabı, araya mesaj (steer) ya da durdurma.
function runControl(path, body) {
  const proc = runs.get(body?.runId);
  if (!proc) return json({ error: "aktif çalışma yok" }, 404);
  if (path === "/api/stop") {
    proc.kill();
    return json({ ok: true });
  }
  let line;
  if (path === "/api/answer") {
    if (typeof body.id !== "string" || body.id.length > 200) return json({ error: "soru kimliği geçersiz" }, 400);
    line = body.dismissed
      ? { type: "ask_answer", id: body.id, dismissed: true }
      : { type: "ask_answer", id: body.id, answers: (Array.isArray(body.answers) ? body.answers : []).map(String).slice(0, 20) };
  } else {
    if (typeof body.text !== "string" || !body.text.trim() || body.text.length > 20000) return json({ error: "metin geçersiz" }, 400);
    line = { type: "user", content: body.text };
  }
  try {
    proc.stdin.write(`${JSON.stringify(line)}\n`);
    proc.stdin.flush();
  } catch {
    return json({ error: "çalışma girdisi kapalı" }, 409);
  }
  return json({ ok: true });
}

async function tmux(...args) {
  const p = Bun.spawn([TMUX, ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  if (code !== 0) throw new Error(err.trim() || `tmux ${args[0]} çıkış kodu ${code}`);
  return out;
}

// Short-TTL coalesced window list cache prevents redundant tmux spawns on rapid keypresses/polls
let windowsCache = null;
let windowsInFlight = null;
const WINDOWS_TTL_MS = 800;

async function listWindows(force = false) {
  if (!force && windowsCache && Date.now() - windowsCache.at < WINDOWS_TTL_MS) {
    return windowsCache.items;
  }
  if (windowsInFlight) return windowsInFlight;
  windowsInFlight = (async () => {
    try {
      const out = await tmux(
        "list-windows", "-a", "-F",
        "#{session_name}:#{window_index}@@@#{window_name}@@@#{pane_current_command}@@@#{window_activity}@@@#{window_active}",
      );
      const items = out.trim().split("\n").filter(Boolean).map((line) => {
        const [target, name, cmd, activity, active] = line.split("@@@");
        return { target, name, cmd, activity: Number(activity), active: active === "1" };
      });
      windowsCache = { at: Date.now(), items };
      return items;
    } finally {
      windowsInFlight = null;
    }
  })();
  return windowsInFlight;
}

let previewCache = null;
let previewInFlight = null;
const PREVIEW_TTL_MS = 1000;

async function listWindowsWithPreview() {
  if (previewCache && Date.now() - previewCache.at < PREVIEW_TTL_MS) return previewCache.items;
  if (previewInFlight) return previewInFlight;
  previewInFlight = (async () => {
    try {
      const wins = (await listWindows(true)).map((w) => ({ ...w }));
      await Promise.all(wins.slice(0, 40).map(async (w) => {
        const text = await tmux("capture-pane", "-p", "-J", "-t", w.target).catch(() => "");
        const lines = text.split("\n");
        let last = "";
        for (let i = lines.length - 1; i >= 0; i--) {
          const trimmed = lines[i].trim();
          if (trimmed) { last = trimmed; break; }
        }
        w.preview = last.slice(0, 120);
      }));
      previewCache = { at: Date.now(), items: wins };
      return wins;
    } finally {
      previewInFlight = null;
    }
  })();
  return previewInFlight;
}

async function checkTarget(t) {
  if (typeof t !== "string" || !TARGET_RE.test(t)) return false;
  const wins = await listWindows();
  if (wins.some((w) => w.target === t)) return true;
  // Miss fallback: force-refresh once in case a brand-new window was just opened
  return (await listWindows(true)).some((w) => w.target === t);
}

export function createKonsolHandler(deps = {}) {
  const owner = deps.owner ?? OWNER;
  const botsDir = deps.botsDir ?? BOTS_DIR;
  const nakataBin = deps.nakataBin ?? NAKATA;
  return async function handle(req) {
    if (req.headers.get("tailscale-user-login") !== owner) return new Response("forbidden", { status: 403 });
    const url = new URL(req.url);

    // Pre-compressed RAM-cached static pages with mtime invalidation + ETag 304
    if (req.method === "GET" && url.pathname === "/") return serveStaticFile(req, "app.html", false);
    if (req.method === "GET" && url.pathname === "/konsol") return serveStaticFile(req, "panel.html", false);
    if (req.method === "GET" && url.pathname === "/manifest.json") return serveStaticFile(req, "manifest.json", false);
    if (req.method === "GET" && /^\/icon-(192|512)\.png$/.test(url.pathname)) {
      return serveStaticFile(req, url.pathname.slice(1), true);
    }

    if (req.method === "GET" && url.pathname === "/api/windows") {
      return json(await listWindowsWithPreview(), 200, req, "no-cache");
    }

    if (req.method === "GET" && url.pathname === "/api/pane") {
      const t = url.searchParams.get("t");
      if (!(await checkTarget(t))) return json({ error: "pencere yok" }, 404, req);
      const text = await tmux("capture-pane", "-p", "-J", "-t", t, "-S", "-300");
      return json({ text: text.replace(/\s+$/, "") }, 200, req, "no-cache");
    }

    if (req.method === "POST" && (url.pathname === "/api/send" || url.pathname === "/api/key")) {
      const body = await req.json().catch(() => null);
      if (!body || !(await checkTarget(body.t))) return json({ error: "pencere yok" }, 404, req);
      if (url.pathname === "/api/key") {
        if (!KEYS.has(body.key)) return json({ error: "tuş izinli değil" }, 400, req);
        await tmux("send-keys", "-t", body.t, body.key);
      } else {
        if (typeof body.text !== "string" || body.text.length > 8000) return json({ error: "metin geçersiz" }, 400, req);
        if (body.text) await tmux("send-keys", "-t", body.t, "-l", body.text);
        if (body.enter) await tmux("send-keys", "-t", body.t, "Enter");
      }
      return json({ ok: true }, 200, req);
    }

    if (req.method === "GET" && url.pathname === "/api/sessions") {
      const dir = await workspace(url.searchParams.get("cwd"));
      if (!dir) return json({ error: "klasör geçersiz" }, 400, req);
      return json({ cwd: dir, sessions: await listSessions(dir) }, 200, req, "no-cache");
    }

    if (req.method === "GET" && url.pathname === "/api/session") {
      const messages = await readSession(url.searchParams.get("path"));
      if (!messages) return json({ error: "session yok" }, 404, req);
      return json(messages, 200, req, "no-cache");
    }

    if (req.method === "GET" && url.pathname === "/api/bots") return json(listBotsInDir(botsDir), 200, req, "no-cache");
    if (req.method === "POST" && url.pathname === "/api/bot") {
      const res = saveBotInDir(await req.json().catch(() => null), botsDir);
      return json(res.ok ? { ok: true, bot: res.bot } : { error: res.error }, res.ok ? 200 : (res.status || 400), req);
    }
    if (req.method === "POST" && url.pathname === "/api/bot/teach") {
      const body = await req.json().catch(() => null);
      const res = teachBotInDir(body?.name, body?.text, botsDir, "konsol");
      return json(res.ok ? { ok: true, added: res.added, bot: res.bot } : { error: res.error }, res.ok ? 200 : (res.status || 400), req);
    }
    if (req.method === "POST" && url.pathname === "/api/bot/forget") {
      const body = await req.json().catch(() => null);
      const query = body?.index ?? body?.text ?? body?.query;
      const res = forgetBotLessonInDir(body?.name, query, botsDir);
      return json(res.ok ? { ok: true, forgotten: res.forgotten, bot: res.bot } : { error: res.error }, res.ok ? 200 : (res.status || 400), req);
    }
    if (req.method === "POST" && url.pathname === "/api/bot/delete") {
      const res = deleteBotInDir((await req.json().catch(() => ({})))?.name, botsDir);
      return json(res.ok ? { ok: true } : { error: res.error }, res.ok ? 200 : (res.status || 400), req);
    }
    if (req.method === "POST" && url.pathname === "/api/chat") {
      return chat(await req.json().catch(() => null), { botsDir, nakataBin, env: deps.env });
    }
    if (req.method === "POST" && url.pathname === "/api/music") return identifyMusic(await req.json().catch(() => null));

    if (req.method === "POST" && ["/api/answer", "/api/steer", "/api/stop"].includes(url.pathname)) {
      return runControl(url.pathname, await req.json().catch(() => null));
    }

    return new Response("not found", { status: 404 });
  };
}

if (import.meta.main) {
  // Eagerly warm shell environment in background on boot so first /api/chat has 0ms env delay
  void shellEnv();
  const handle = createKonsolHandler();
  Bun.serve({
    hostname: "127.0.0.1",
    port: PORT,
    idleTimeout: 255,
    async fetch(req) {
      try {
        return await handle(req);
      } catch (e) {
        return json({ error: String(e.message || e) }, 500, req);
      }
    },
  });
  console.log(`konsol 127.0.0.1:${PORT}`);
}
