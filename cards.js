"use strict";
// Harmony card runtime: shared state + native-process / docker container lifecycle.
// Used by hub.js (API + UI) and ensure-cards.js (deploy supervisor).
const fs = require("fs");
const path = require("path");
const http = require("http");
const net = require("net");
const crypto = require("crypto");
const { spawn } = require("child_process");

const ROOT = __dirname;
const WORKSPACES = path.join(ROOT, "workspaces");
const LOGS = path.join(ROOT, "logs");
const ARCHIVE = path.join(LOGS, "archive");
const STATE_DIR = path.join(ROOT, "state");
const CHAT_DIR = path.join(STATE_DIR, "chat");
const CARDS_STATE = path.join(STATE_DIR, "cards.json");
const TOKENS_STATE = path.join(STATE_DIR, "llm-hub-tokens.json");
const TOOLS_STATE = path.join(STATE_DIR, "tools.json");
const THINKING_STATE = path.join(STATE_DIR, "thinking-level.json");
const LOCK_FILE = process.env.HARMONY_CARDS_LOCK || (process.platform === "win32" ? path.join(ROOT, "state", "harmony-cards.lock") : "/tmp/harmony-cards.lock");
const NODE_BIN = process.env.HARMONY_NODE_BIN || (process.platform === "win32" ? path.join(ROOT, "node", "node.exe") : "/Users/jiang/local/node-v26.13.0-darwin-arm64/bin/node");
const DOCKER_BIN = process.env.HARMONY_DOCKER_BIN || (process.platform === "win32" ? "docker" : path.join(ROOT, "bin", "docker"));
const COLIMA_BIN = process.env.HARMONY_COLIMA_BIN || path.join(ROOT, "bin", "colima");
const GIT_BIN = process.env.HARMONY_GIT_BIN || (process.platform === "win32" ? "git" : "/usr/bin/git");
const TOOL_PATH = process.env.HARMONY_TOOL_PATH || (process.platform === "win32" ? [path.join(ROOT, "node"), path.join(ROOT, "frp"), process.env.PATH || ""].join(";") : "/Users/jiang/harmony/bin:/Users/jiang/harmony/lima/bin:/Users/jiang/local/node-v26.13.0-darwin-arm64/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin");
const HOME_DIR = process.env.HOME || process.env.USERPROFILE || (process.platform === "win32" ? ROOT : "/Users/jiang");
const DEFAULT_DOCKER_IMAGE = process.env.HARMONY_DEFAULT_DOCKER_IMAGE || "hermit-agent-claude:latest"; // harness 同款镜像（Jim 2026-12-29）
const NATIVE_HUB_URL = process.env.HARMONY_NATIVE_HUB_URL || "http://127.0.0.1:19080";
const DOCKER_HUB_URL = process.env.HARMONY_DOCKER_HUB_URL || (process.platform === "win32" ? "http://host.docker.internal:19080" : "http://host.lima.internal:19080");
const DEFAULT_LLM_PROFILE = process.env.HARMONY_LLM_PROFILE_DEFAULT || "harmony-llm";
const SERVICE_PORT = 8082;
const RESERVED_NAMES = new Set(["panel", "api", "ssh", "admin", "www", "hub", "restart", "recreate", "delete"]);
const THINKING_LEVELS = ["high", "medium", "low"];
const THINKING_LABELS = { high: "高", medium: "中", low: "低" };
// ---------- harness-aligned naming / port / discovery rules ----------
// New cards: host port from 19081 upward, container/card name "<port>-<name>" (harness rule).
// Background containers created by agents are discovered by naming rule / labels / published port in the
// reserved ranges, or by TCP scan + GET /health 200 on 127.0.0.1 in the reserved ranges.
const HARNESS_PORT_START = Number(process.env.HARMONY_HARNESS_PORT_START || 20081);
const HARNESS_PORT_END = Number(process.env.HARMONY_HARNESS_PORT_END || 20999);
const LEGACY_PORT_START = Number(process.env.HARMONY_LEGACY_PORT_START || 18182);
const LEGACY_PORT_END = Number(process.env.HARMONY_LEGACY_PORT_END || 18199);
const DISCOVERY_RANGES = (() => {
  const raw = process.env.HARMONY_DISCOVERY_RANGES || "";
  const out = [];
  for (const part of raw.split(",").map(s => s.trim()).filter(Boolean)) {
    const m = part.match(/^(\d+)-(\d+)$/); if (m) out.push([Number(m[1]), Number(m[2])]);
  }
  if (!out.length) { out.push([HARNESS_PORT_START, HARNESS_PORT_END]); out.push([LEGACY_PORT_START, LEGACY_PORT_END]); }
  return out;
})();
const DISCOVERY_SKIP_PORTS = new Set([19080, 8443, 8080, 20000, 19091, 20080, 20091, ...(process.env.HARMONY_DISCOVERY_SKIP || "").split(",").map(s => Number(s.trim())).filter(Boolean)]);
const DISCOVERY_STATE = path.join(STATE_DIR, "discovery.json");
const DISCOVERY_LABELS = ["harmony.managed=true", "harmony.card=<name>", "harmony.discovered=true", "harmony.port=<port>", "harmony.type=<type>"];
function sanitizeNamePart(raw) { return String(raw == null ? "" : raw).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48); }
function inDiscoveryPort(port) { const p = Number(port); if (!Number.isFinite(p)) return false; for (const [a, b] of DISCOVERY_RANGES) if (p >= a && p <= b) return true; return false; }

// Containerized-hub support: map container-side harmony root to a daemon-recognizable host path for docker -v.
const HOST_ROOT = process.env.HARMONY_HOST_ROOT || "";
function hostPath(p) { if (HOST_ROOT && String(p).startsWith(ROOT)) return HOST_ROOT + String(p).slice(ROOT.length); return p; }
function ensureDirs() {
  for (const d of [WORKSPACES, LOGS, ARCHIVE, STATE_DIR, CHAT_DIR, path.join(ROOT, "tmp")]) fs.mkdirSync(d, { recursive: true });
}
ensureDirs();

function baseEnv(extra) {
  return { PATH: TOOL_PATH, HOME: HOME_DIR, LANG: process.env.LANG || "en_US.UTF-8", TMPDIR: process.env.TMPDIR || (process.platform === "win32" ? path.join(ROOT, "tmp") : "/tmp"), ...(extra || {}) };
}
function nowIso() { return new Date().toISOString(); }
function tag() {
  const d = new Date(); const p = n => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function readJson(file, fallback) {
  try { const raw = fs.readFileSync(file, "utf8"); const v = JSON.parse(raw); return v == null ? fallback : v; } catch { return fallback; }
}
function writeJson(file, obj, mode) {
  ensureDirs();
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + "\n", mode ? { mode } : undefined);
  if (mode) { try { fs.chmodSync(file, mode); } catch {} }
}

// Run a host command (docker/colima/git/ps) with a clean environment and optional timeout.
function sh(cmd, args, opts = {}) {
  return new Promise(resolve => {
    let stdout = ""; let stderr = ""; let settled = false; let timer = null;
    let child;
    try { child = spawn(cmd, args, { env: baseEnv(opts.env), stdio: ["ignore", "pipe", "pipe"] }); }
    catch (e) { return resolve({ ok: false, code: -1, stdout: "", stderr: String(e && e.message || e) }); }
    const done = (code, extra) => {
      if (settled) return; settled = true; if (timer) clearTimeout(timer);
      resolve({ ok: code === 0, code: code == null ? -1 : code, stdout, stderr, ...(extra || {}) });
    };
    child.stdout.on("data", d => { if (stdout.length < 8000000) stdout += d; });
    child.stderr.on("data", d => { if (stderr.length < 600000) stderr += d; });
    child.on("error", e => { stderr += String(e && e.message || e); done(-1); });
    child.on("close", c => done(c));
    if (opts.timeout) timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} done(-2, { timedOut: true }); }, opts.timeout);
  });
}

// Cross-process lock so hub mutations and the deploy supervisor never race on the same card.
async function withLock(fn, timeoutMs = 60000) {
  ensureDirs();
  const started = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(LOCK_FILE, "wx");
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      try { return await fn(); } finally { try { fs.unlinkSync(LOCK_FILE); } catch {} }
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      try { const st = fs.statSync(LOCK_FILE); if (Date.now() - st.mtimeMs > 180000) { fs.unlinkSync(LOCK_FILE); continue; } } catch {}
      if (Date.now() - started > timeoutMs) { const err = new Error("card state is busy, please retry"); err.status = 409; throw err; }
      await sleep(120);
    }
  }
}

function validName(n) { return typeof n === "string" && /^[a-z0-9]([a-z0-9_-]{0,61}[a-z0-9])?$/.test(n) && !RESERVED_NAMES.has(n); }
function validateName(n) {
  if (!validName(n)) {
    const e = new Error("invalid card name: use lowercase letters, digits and hyphens (1-63 chars; reserved: panel, api, ssh, admin, www, hub)");
    e.status = 400; throw e;
  }
}

// ---------- state: cards ----------
function defaultThinking() { const t = readJson(THINKING_STATE, {}); return THINKING_LEVELS.includes(t.level) ? t.level : "high"; }
function normalizeCard(name, c) {
  const runtime = c.runtime === "docker" ? "docker" : "native";
  const discovered = c.discovered === true;
  let command = null;
  if (Array.isArray(c.command)) command = c.command.map(String);
  else if (typeof c.command === "string" && c.command.trim()) command = [c.command.trim()];
  const port = Number(c.port) || 0;
  const cpu = Number(c.cpu_cores);
  return {
    name,
    port,
    workspace: c.workspace || path.join(WORKSPACES, name),
    createdAt: c.createdAt || nowIso(),
    type: String(c.type || c.agent_type || "claude"),
    runtime,
    llmHub: c.llmHub === true,
    llmProfile: typeof c.llmProfile === "string" && c.llmProfile ? c.llmProfile : DEFAULT_LLM_PROFILE,
    llmProfileExplicit: c.llmProfileExplicit === true,
    image: runtime === "docker" ? (typeof c.image === "string" && c.image ? c.image : (discovered ? null : DEFAULT_DOCKER_IMAGE)) : null,
    command: runtime === "docker" ? command : null,
    runCommand: runtime === "native" && Array.isArray(c.runCommand) && c.runCommand.length ? c.runCommand.map(String) : null,
    discovered,
    discovery: runtime === "docker" && c.discovery === "docker" ? "docker" : (runtime === "docker" && c.discovery === "port" ? "port" : null),
    runSpec: (runtime === "docker" && c.runSpec && typeof c.runSpec === "object") ? c.runSpec : null,
    discoveredAt: discovered ? (c.discoveredAt || c.createdAt || nowIso()) : null,
    cpu_cores: Number.isFinite(cpu) && cpu > 0 ? Math.floor(cpu) : 4,
    extraPorts: Array.isArray(c.extraPorts) ? c.extraPorts.map(String) : [],
    state: ["idle", "thinking", "done"].includes(c.state) ? c.state : "idle",
    pid: runtime === "native" ? (c.pid || null) : null,
    dockerId: runtime === "docker" ? (c.dockerId || null) : null,
    thinkingLevel: THINKING_LEVELS.includes(c.thinkingLevel) ? c.thinkingLevel : null,
    lastError: c.lastError || null,
    updatedAt: c.updatedAt || c.createdAt || nowIso(),
  };
}
function loadCards() {
  const raw = readJson(CARDS_STATE, {}); const out = {};
  for (const [n, c] of Object.entries(raw)) if (c && typeof c === "object") out[n] = normalizeCard(n, c);
  return out;
}
function saveCards(cards) { writeJson(CARDS_STATE, cards); }

// ---------- state: per-card llm-hub tokens (never exposed by any API/log) ----------
function loadTokens() { const t = readJson(TOKENS_STATE, {}); return t && typeof t === "object" ? t : {}; }
function saveTokens(t) { writeJson(TOKENS_STATE, t, 0o600); }
function tokenFor(name) { const t = loadTokens(); return t[name] && t[name].token ? t[name].token : null; }
function rotateToken(name, profile) {
  const t = loadTokens();
  const token = crypto.randomBytes(24).toString("hex");
  t[name] = { token, profile: profile || null, createdAt: nowIso() };
  saveTokens(t);
  return token;
}
function revokeToken(name) { const t = loadTokens(); if (t[name]) { delete t[name]; saveTokens(t); } }
function cardByToken(token) {
  if (!token) return null;
  const t = loadTokens();
  for (const [name, rec] of Object.entries(t)) if (rec && rec.token === token) return { name, ...rec };
  return null;
}

// ---------- state: tool registry (register button) ----------
function loadTools() { const t = readJson(TOOLS_STATE, {}); return t && typeof t === "object" ? t : {}; }
function saveTools(t) { writeJson(TOOLS_STATE, t); }
function isRegistered(name) { return !!loadTools()[name]; }

// ---------- state: thinking level ----------
function currentThinking() { return defaultThinking(); }
function setThinking(level) { if (!THINKING_LEVELS.includes(level)) return false; writeJson(THINKING_STATE, { level, updatedAt: nowIso() }); return true; }
function thinkingInfo() { return { level: currentThinking(), levels: THINKING_LEVELS, labels: THINKING_LABELS }; }

// ---------- chat history / logs ----------
function logFile(name) { return path.join(LOGS, name + ".log"); }
function chatLogFile(name) { return path.join(LOGS, name + ".chat.log"); }
function chatFile(name) { return path.join(CHAT_DIR, name + ".json"); }
function readTailLines(file, n) {
  try { const data = fs.readFileSync(file, "utf8"); const lines = data.split(/\r?\n/); return lines.slice(-Math.max(1, n)).join("\n"); } catch { return ""; }
}
function readAll(file) { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } }
function appendLog(file, text) { ensureDirs(); try { fs.appendFileSync(file, text.endsWith("\n") ? text : text + "\n"); } catch {} }
function loadChat(name) { const h = readJson(chatFile(name), []); return Array.isArray(h) ? h : []; }
function saveChat(name, msgs) { ensureDirs(); fs.writeFileSync(chatFile(name), JSON.stringify(msgs.slice(-24), null, 2) + "\n"); }
function clearChat(name) { ensureDirs(); fs.writeFileSync(chatFile(name), "[]\n"); }
function archiveFile(file) {
  if (!fs.existsSync(file)) return null;
  try { if (fs.statSync(file).size === 0) return null; } catch { return null; }
  ensureDirs();
  const dst = path.join(ARCHIVE, path.basename(file) + "." + Date.now());
  try { fs.renameSync(file, dst); return dst; } catch { return null; }
}

// ---------- workspace ----------
function workspaceFor(name) { return path.join(WORKSPACES, name); }
function ensureWorkspace(card, opts = {}) {
  const ws = card.workspace || workspaceFor(card.name);
  fs.mkdirSync(path.join(ws, "data"), { recursive: true });
  fs.mkdirSync(path.join(ws, "uploads"), { recursive: true });
  try { fs.chmodSync(path.join(ws, "data"), 0o777); } catch {}
  const readme = path.join(ws, "README.txt");
  if (!fs.existsSync(readme)) {
    fs.writeFileSync(readme, "Hello from " + card.name + "\nCreated " + nowIso() + "\nRuntime: " + card.runtime + "\nWorkspace in card: /workspaces/" + card.name + " (read-write), also /home/agent/.claude/workspace/project. Service entry: user_start.sh (8082).\n");
  }
  if (opts.seedCardJs) {
    const sample = path.join(ROOT, "card.js"); const dst = path.join(ws, "card.js");
    if (!fs.existsSync(dst) && fs.existsSync(sample)) { try { fs.copyFileSync(sample, dst); fs.chmodSync(dst, 0o644); } catch {} }
  }
  if (opts.seedHarness) {
    // harness 约定：镜像启动时跑 project/start.sh；start.sh 转调 user_start.sh（用户服务入口）
    const startSh = path.join(ws, "start.sh");
    if (!fs.existsSync(startSh)) fs.writeFileSync(startSh, "#!/bin/bash\ncd \"$(dirname \"$0\")\"\nmkdir -p logs\nif [ -f user_start.sh ]; then bash user_start.sh >> logs/user_start.log 2>&1 & fi\n");
    const userSh = path.join(ws, "user_start.sh");
    if (!fs.existsSync(userSh)) fs.writeFileSync(userSh, "#!/bin/bash\n# 用户服务入口：把你的服务起在 8082 端口（/health 返回 200）。默认占位 health 服务，建好真服务后替换本文件。\nexec python3 -c \"from http.server import BaseHTTPRequestHandler,HTTPServer;\nclass H(BaseHTTPRequestHandler):\n def do_GET(self):\n  b=b'{\\\"ok\\\":true}'; self.send_response(200); self.send_header('Content-Type','application/json'); self.send_header('Content-Length',str(len(b))); self.end_headers(); self.wfile.write(b)\n def log_message(self,*a): pass\nHTTPServer(('0.0.0.0',8082),H).serve_forever()\"\n");
    try { fs.chmodSync(startSh, 0o755); fs.chmodSync(userSh, 0o755); } catch {}
    // hub 以 root 建目录，卡内 agent(uid 501) 需可写：workspace 及子目录放开权限
    for (const d of [ws, path.join(ws, "data"), path.join(ws, "uploads"), path.join(ws, "logs")]) {
      try { fs.mkdirSync(d, { recursive: true }); fs.chmodSync(d, 0o777); } catch {}
    }
  }
  return ws;
}
function readClaudeAgent(card) { return readAll(path.join(card.workspace, "claudeagent.md")); }
function writeClaudeAgent(card, content) {
  fs.mkdirSync(card.workspace, { recursive: true });
  const file = path.join(card.workspace, "claudeagent.md");
  fs.writeFileSync(file, String(content == null ? "" : content));
  return fs.statSync(file).size;
}

// ---------- probes ----------
function httpProbe(port, p = "/health", timeout = 1500, host = "127.0.0.1") {
  return new Promise(resolve => {
    const req = http.get({ host, port, path: p, timeout }, res => {
      let body = ""; res.on("data", d => { if (body.length < 8000) body += d; });
      res.on("end", () => { let json = null; try { json = JSON.parse(body); } catch {} resolve({ ok: res.statusCode === 200, status: res.statusCode, body, json }); });
    });
    req.on("error", e => resolve({ ok: false, error: e.code || e.message }));
    req.on("timeout", () => { req.destroy(); resolve({ ok: false, error: "timeout" }); });
  });
}
function tcpOpen(port, timeout = 500) {
  return new Promise(resolve => {
    const sock = net.connect({ host: "127.0.0.1", port });
    let done = false; const fin = v => { if (done) return; done = true; try { sock.destroy(); } catch {} resolve(v); };
    sock.setTimeout(timeout);
    sock.once("connect", () => fin(true));
    sock.once("timeout", () => fin(false));
    sock.once("error", () => fin(false));
  });
}
function pidAlive(pid) { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } }
async function nativeProcessAlive(card) {
  if (!card.pid || !pidAlive(card.pid)) return false;
  if (process.platform === "win32") return true;
  const r = await sh("/bin/ps", ["-p", String(card.pid), "-o", "command="], { timeout: 3000 });
  if (!r.ok) return true;
  const cmd = r.stdout || "";
  if (Array.isArray(card.runCommand) && card.runCommand.length) return cmd.includes(card.name);
  return cmd.includes("card.js") && cmd.includes(card.name);
}
async function cardStatus(card) {
  if (card.runtime === "docker") {
    // Port-scanned external service: health/status come from the listening port + /health only.
    if (card.discovered && card.discovery === "port") {
      const open = await tcpOpen(card.port, 500);
      const probe = open ? await httpProbe(card.port, "/health", 1500, "host.docker.internal") : null;
      return { status: open ? "running" : "stopped", running: open, health: open ? (probe && probe.ok ? "healthy" : "unhealthy") : "unknown", probe };
    }
    const info = await dockerInspect(card.name);
    if (!info) {
      // Discovered container whose container cannot be inspected (docker down or container gone): fall back to the port.
      if (card.discovered) {
        const open = await tcpOpen(card.port, 500);
        const probe = open ? await httpProbe(card.port, "/health", 1500, "host.docker.internal") : null;
        return { status: open ? "running" : "stopped", running: open, health: open ? (probe && probe.ok ? "healthy" : "unhealthy") : "unknown", probe };
      }
      return { status: "missing", running: false, health: "unknown", probe: null };
    }
    const running = !!(info.State && info.State.Running);
    const rawStatus = (info.State && info.State.Status) || (running ? "running" : "exited");
    const status = running ? "running" : rawStatus;
    const probe = running ? await httpProbe(card.port, "/health", 1500, "host.docker.internal") : null;
    return { status, running, health: running ? (probe && probe.ok ? "healthy" : "unhealthy") : "unknown", probe, inspect: info };
  }
  const alive = await nativeProcessAlive(card);
  const open = await tcpOpen(card.port, 500);
  const running = alive || open;
  const probe = running ? await httpProbe(card.port, "/health", 1500) : null;
  return { status: running ? "running" : "stopped", running, health: running ? (probe && probe.ok ? "healthy" : "unhealthy") : "unknown", probe };
}
async function waitCardReady(card, timeoutMs = 25000) {
  const start = Date.now(); let last = await cardStatus(card);
  while (Date.now() - start < timeoutMs) {
    last = await cardStatus(card);
    if (last.health === "healthy") return last;
    if (card.runtime === "docker" && last.running === false) {
      // give a freshly started container a moment; then stop waiting if it exited.
      if (Date.now() - start > 2500) return last;
    }
    if (card.runtime === "native" && !last.running && Date.now() - start > 2500) return last;
    await sleep(250);
  }
  return last;
}

// ---------- docker ----------
let _dockerOkAt = 0; let _dockerOk = false; let _hostCpus = 0;
async function dockerAvailable(force) {
  if (!force && Date.now() - _dockerOkAt < 2000) return _dockerOk;
  const r = await sh(DOCKER_BIN, ["info", "--format", "{{.ServerVersion}}"], { timeout: 8000 });
  _dockerOk = r.ok; _dockerOkAt = Date.now(); return _dockerOk;
}
async function ensureDocker() {
  if (await dockerAvailable(true)) return true;
  if (process.platform !== "win32") await sh(COLIMA_BIN, ["start"], { timeout: 180000 });
  _dockerOkAt = 0;
  return dockerAvailable(true);
}
async function hostCpuCount() {
  if (_hostCpus) return _hostCpus;
  const r = await sh(DOCKER_BIN, ["info", "--format", "{{.NCPU}}"], { timeout: 8000 });
  const n = parseInt((r.stdout || "").trim(), 10);
  _hostCpus = Number.isFinite(n) && n > 0 ? n : 2;
  return _hostCpus;
}
// Containers whose inspect hangs daemon-side (2026-12-30: 20083-prism_minimax).
// Cache the timeout for 5 min so card lists don't pay 8s+10s per request.
const _inspectWedged = new Map();
function inspectWedged(name) {
  const at = _inspectWedged.get(name);
  return !!(at && (Date.now() - at) < 300000);
}
async function dockerInspectEx(name) {
  if (inspectWedged(name)) return { info: null, timedOut: true, error: "inspect wedged (cached)" };
  const r = await sh(DOCKER_BIN, ["inspect", name], { timeout: 8000 });
  if (!r.ok) {
    if (r.timedOut) _inspectWedged.set(name, Date.now());
    return { info: null, timedOut: !!r.timedOut, error: (r.stderr || "").trim().slice(0, 300) };
  }
  _inspectWedged.delete(name);
  try { const arr = JSON.parse(r.stdout); return { info: arr && arr[0] ? arr[0] : null, timedOut: false, error: null }; }
  catch { return { info: null, timedOut: false, error: "inspect output not JSON" }; }
}
async function dockerInspect(name) {
  const r = await dockerInspectEx(name);
  return r.info;
}
async function dockerLogs(name, tail) {
  const args = ["logs"]; if (tail) args.push("--tail", String(tail)); args.push(name);
  const r = await sh(DOCKER_BIN, args, { timeout: 10000 });
  return [r.stdout, r.stderr].filter(s => s && s.trim()).join("\n");
}
function dockerEnv(card, token) {
  const env = {
    CARD_NAME: card.name,
    CARD_PORT: String(SERVICE_PORT),
    CARD_SERVICE_PORT: String(SERVICE_PORT),
    CARD_SLOT: "/workspaces/" + card.name,
    CARD_DATA: "/workspaces/" + card.name + "/data",
    HARMONY_CARD_RUNTIME: "docker",
    HARMONY_CARD_WORKSPACE: "/workspaces/" + card.name,
    HARMONY_THINKING_LEVEL: card.thinkingLevel || currentThinking(),
  };
  if (card.llmHub) {
    env.HARMONY_LLM_HUB_URL = DOCKER_HUB_URL;
    env.HARMONY_LLM_HUB_TOKEN = token || tokenFor(card.name) || "";
    env.HARMONY_LLM_HUB_PROFILE = card.llmProfile || DEFAULT_LLM_PROFILE;
  }
  return env;
}
function nativeEnv(card, token) {
  const env = {
    CARD_NAME: card.name,
    CARD_PORT: String(card.port),
    CARD_SERVICE_PORT: String(SERVICE_PORT),
    CARD_SLOT: card.workspace,
    CARD_DATA: path.join(card.workspace, "data"),
    HARMONY_CARD_RUNTIME: "native",
    CARD_HOST: process.env.HARMONY_CARD_HOST || "127.0.0.1",
    HARMONY_THINKING_LEVEL: card.thinkingLevel || currentThinking(),
  };
  if (card.llmHub) {
    env.HARMONY_LLM_HUB_URL = NATIVE_HUB_URL;
    env.HARMONY_LLM_HUB_TOKEN = token || tokenFor(card.name) || "";
    env.HARMONY_LLM_HUB_PROFILE = card.llmProfile || DEFAULT_LLM_PROFILE;
  }
  return env;
}
async function dockerEnvMatches(card, token) {
  const info = await dockerInspect(card.name);
  if (!info) return false;
  const envArr = (info.Config && info.Config.Env) || [];
  const map = {};
  for (const kv of envArr) { const i = kv.indexOf("="); if (i > 0) map[kv.slice(0, i)] = kv.slice(i + 1); }
  const want = dockerEnv(card, token);
  for (const [k, v] of Object.entries(want)) if (map[k] !== v) return false;
  for (const k of Object.keys(map)) if (k.startsWith("HARMONY_LLM_HUB_") && !(k in want)) return false;
  return true;
}
async function dockerRunCard(card, token) {
  const existing = await dockerInspect(card.name);
  if (existing) {
    const lbl = (existing.Config && existing.Config.Labels) || {};
    if (lbl["harmony.managed"] === "true") { await sh(DOCKER_BIN, ["rm", "-f", card.name], { timeout: 20000 }); }
    else return { ok: false, error: "docker container name \"" + card.name + "\" already exists and is not managed by harmony" };
  }
  const env = dockerEnv(card, token);
  const hostCpus = await hostCpuCount();
  const args = ["run", "-d", "--gpus", "all", "--name", card.name,
    "--label", "harmony.card=" + card.name, "--label", "harmony.managed=true", "--label", "harmony.runtime=docker",
    "-p", "127.0.0.1:" + card.port + ":" + SERVICE_PORT];
  for (const p of card.extraPorts) {
    const parts = String(p).split(":"); if (parts.length === 2) args.push("-p", "127.0.0.1:" + parts[1] + ":" + parts[0]);
  }
  // harness 式：workspace 可写，同时挂到 /workspaces/<name> 与镜像约定的 project 目录
  args.push("-v", hostPath(card.workspace) + ":/workspaces/" + card.name + ":rw", "-v", hostPath(card.workspace) + ":/home/agent/.claude/workspace/project:rw");
  for (const [k, v] of Object.entries(env)) args.push("-e", k + "=" + v);
  const cpus = Math.min(Number(card.cpu_cores) || 2, hostCpus);
  if (cpus > 0) args.push("--cpus", String(cpus));
  args.push(card.image, ...(card.command || []));
  const r = await sh(DOCKER_BIN, args, { timeout: 240000 });
  if (!r.ok) return { ok: false, error: (r.stderr || r.stdout || "docker run failed").trim().slice(0, 900) };
  const id = (r.stdout || "").trim().split(/\s+/)[0] || null;
  return { ok: true, id };
}

// ---------- discovery adapter (agent-created background containers / processes) ----------
// Rules (documented in HARMONY_API_CONTRACT.md §8 / HARMONY_ALIGN_NOTES.md):
//  A. Docker source (when docker is available): a container is adopted when ANY of:
//     - labels include harmony.managed=true / harmony.discovered=true / harmony.card=<name>;
//     - container name matches ^<5-digit port>-<name>$ with port in the reserved ranges;
//     - it publishes a host port inside the reserved ranges (mapped to container 8082, or any port when no 8082);
//       the published host port becomes the card port; card name = container name if it already follows
//       <port>-<name>, otherwise <port>-<sanitized container name> (labels harmony.card/harmony.port override).
//     Known harmony-managed docker cards (card-docker-node etc.) are never re-adopted as discovered.
//  B. Port-scan source (always): TCP connect 127.0.0.1 over reserved ranges; /health must return HTTP 200.
//     Name = /health JSON card|name|container_name (if already <port>-<name> use as-is, else prepend <port>-),
//     fallback <port>-svc. Other services in the ranges without /health 200 are ignored.
//  Discovered cards are runtime=docker, discovered=true, discovery=docker|port. They are garbage-collected when
//  the container disappears / the port stops listening. Deleting a docker-discovered card removes the container;
//  deleting a port-discovered card only unregisters it and puts its port on the ignore list until it closes.
function loadDiscoveryState() {
  const s = readJson(DISCOVERY_STATE, {});
  return { lastScanAt: s.lastScanAt || null, lastResult: s.lastResult || null, ignored: (s.ignored && typeof s.ignored === "object") ? s.ignored : {} };
}
function saveDiscoveryState(s) { writeJson(DISCOVERY_STATE, s); }
function ignorePort(port, name, reason) {
  const st = loadDiscoveryState(); const p = String(port);
  st.ignored[p] = { name: name || "", at: nowIso(), reason: reason || "deleted" };
  saveDiscoveryState(st);
}
function clearIgnored() { const st = loadDiscoveryState(); st.ignored = {}; saveDiscoveryState(st); }
function discoveryRules() {
  return {
    naming: "<5-digit-port>-<name>",
    newCardPorts: HARNESS_PORT_START + "-" + HARNESS_PORT_END,
    ranges: DISCOVERY_RANGES.map(r => r[0] + "-" + r[1]),
    skipPorts: Array.from(DISCOVERY_SKIP_PORTS).sort((a, b) => a - b),
    dockerLabels: DISCOVERY_LABELS,
    dockerSource: "label harmony.* OR name ^<port>-<name>$ OR published host port in ranges",
    portScan: "127.0.0.1 TCP open in ranges AND GET /health returns 200; name from health JSON card/name/container_name else <port>-svc",
    interval: "hub timer ~" + (Number(process.env.HARMONY_DISCOVERY_INTERVAL_MS || 15000) / 1000) + "s + ensure-cards every 60s; POST /api/discovery/scan for immediate scan",
    knownCards: "cards already registered via POST /api/agents (native or docker) are never adopted/touched by discovery",
    delete: "discovery=docker -> docker rm -f; discovery=port -> unregister + ignore port until it closes",
  };
}
function specFromInspect(info) {
  if (!info || typeof info !== "object") return null;
  const c = info.Config || {}; const hc = info.HostConfig || {};
  const env = Array.isArray(c.Env) ? c.Env.filter(x => typeof x === "string") : [];
  const rawPorts = [];
  const addBind = (cp, proto, b) => { if (b && b.HostPort) rawPorts.push({ container: Number(cp), host: Number(b.HostPort), proto: proto || "tcp", hostIp: b.HostIp || "" }); };
  const nsPorts = (info.NetworkSettings && info.NetworkSettings.Ports) || null;
  let used = false;
  if (nsPorts && typeof nsPorts === "object") {
    for (const [k, binds] of Object.entries(nsPorts)) { const [cp, proto] = String(k).split("/"); for (const b of (Array.isArray(binds) ? binds : [])) { addBind(cp, proto, b); used = true; } }
  }
  if (!used && hc.PortBindings && typeof hc.PortBindings === "object") {
    for (const [k, binds] of Object.entries(hc.PortBindings)) { const [cp, proto] = String(k).split("/"); for (const b of (Array.isArray(binds) ? binds : [])) addBind(cp, proto, b); }
  }
  const seen = new Set(); const ports = rawPorts.filter(p => { const k = p.container + ":" + p.host + ":" + p.proto; if (seen.has(k)) return false; seen.add(k); return true; });
  const binds = [];
  for (const m of (info.Mounts || [])) {
    if (!m || !m.Destination) continue;
    if (m.Type === "bind" && m.Source) binds.push({ source: m.Source, dest: m.Destination, ro: m.RW === false });
    else if (m.Type === "volume" && m.Name) binds.push({ volume: m.Name, dest: m.Destination, ro: m.RW === false });
  }
  return {
    image: c.Image || "",
    entrypoint: Array.isArray(c.Entrypoint) ? c.Entrypoint.slice() : (c.Entrypoint ? [c.Entrypoint] : []),
    cmd: Array.isArray(c.Cmd) ? c.Cmd.slice() : (c.Cmd ? [c.Cmd] : []),
    env, labels: (c.Labels && typeof c.Labels === "object") ? c.Labels : {},
    ports, binds,
    workdir: c.WorkingDir || "", user: c.User || "",
    networkMode: hc.NetworkMode || "", restartPolicy: (hc.RestartPolicy && hc.RestartPolicy.Name) || "no",
    hostname: c.Hostname || "",
  };
}
// Build `docker run` args that recreate a discovered container from its inspect snapshot. Best-effort:
// image/entrypoint/cmd/env/labels/ports/binds/workdir/user/network/restart policy are preserved;
// HARMONY_LLM_HUB_* env is stripped and re-injected only when card.llmHub is true.
function dockerRunArgsFromSpec(card, token) {
  const spec = card.runSpec || {}; const labels = spec.labels || {};
  const args = ["run", "-d", "--gpus", "all", "--name", card.name,
    "--label", "harmony.managed=true", "--label", "harmony.card=" + card.name, "--label", "harmony.discovered=true", "--label", "harmony.runtime=docker"];
  for (const [k, v] of Object.entries(labels)) { if (k.startsWith("harmony.") || v == null) continue; args.push("--label", k + "=" + v); }
  const nm = String(spec.networkMode || "").toLowerCase();
  const hostNet = nm === "host";
  if (nm && nm !== "default" && nm !== "bridge") args.push("--network", nm);
  if (!hostNet) {
    for (const p of (spec.ports || [])) {
      const hostIp = p.hostIp && p.hostIp !== "0.0.0.0" && p.hostIp !== "::" ? p.hostIp : "127.0.0.1";
      args.push("-p", hostIp + ":" + p.host + ":" + p.container + (p.proto === "udp" ? "/udp" : ""));
    }
  }
  for (const b of (spec.binds || [])) { const src = b.source || b.volume; if (!src) continue; args.push("-v", src + ":" + b.dest + (b.ro ? ":ro" : "")); }
  const env = [];
  for (const kv of (spec.env || [])) { if (/^HARMONY_LLM_HUB_/.test(kv)) continue; env.push(kv); }
  if (card.llmHub) env.push("HARMONY_LLM_HUB_URL=" + DOCKER_HUB_URL, "HARMONY_LLM_HUB_TOKEN=" + (token || tokenFor(card.name) || ""), "HARMONY_LLM_HUB_PROFILE=" + (card.llmProfile || DEFAULT_LLM_PROFILE));
  for (const kv of env) { if (kv && kv.indexOf("=") > 0) args.push("-e", kv); }
  if (spec.workdir) args.push("-w", spec.workdir);
  if (spec.user) args.push("-u", spec.user);
  // NOTE: Config.Hostname is auto-generated by Docker unless explicitly set; do not pin it on recreate.
  if (spec.restartPolicy && spec.restartPolicy !== "no") args.push("--restart", spec.restartPolicy);
  const entry = Array.isArray(spec.entrypoint) ? spec.entrypoint : [];
  const cmd = Array.isArray(spec.cmd) ? spec.cmd : [];
  if (entry.length) args.push("--entrypoint", String(entry[0]));
  args.push(spec.image || card.image || DEFAULT_DOCKER_IMAGE);
  args.push(...(entry.length ? [...entry.slice(1), ...cmd] : cmd).map(String));
  return args;
}
async function dockerRunFromSpec(card, token) {
  const ok = await ensureDocker();
  if (!ok) return { ok: false, error: "docker unavailable; cannot recreate discovered card" };
  const existing = await dockerInspect(card.name);
  if (existing) {
    const lbl = (existing.Config && existing.Config.Labels) || {};
    if (lbl["harmony.managed"] === "true" || card.discovered) await sh(DOCKER_BIN, ["rm", "-f", card.name], { timeout: 20000 });
    else return { ok: false, error: "docker container name \"" + card.name + "\" is now used by a non-harmony container; refusing to replace" };
  }
  const args = dockerRunArgsFromSpec(card, token);
  const r = await sh(DOCKER_BIN, args, { timeout: 240000 });
  if (!r.ok) return { ok: false, error: (r.stderr || r.stdout || "docker run failed").trim().slice(0, 900) };
  const id = (r.stdout || "").trim().split(/\s+/)[0] || null;
  return { ok: true, id };
}
function extraPortsForDiscovered(spec, primaryHost) {
  const ports = (spec && Array.isArray(spec.ports)) ? spec.ports : [];
  const pref = ports.find(p => p.host === primaryHost && p.container === SERVICE_PORT) || ports.find(p => p.host === primaryHost) || null;
  return ports.filter(p => p !== pref).map(p => p.container + ":" + p.host);
}
function parsePsLine(line) { const parts = String(line || "").split("\t"); return { name: parts[0] || "", image: parts[1] || "", state: parts[2] || "", ports: parts[3] || "", labels: parts[4] || "" }; }
function parseLabels(str) { const out = {}; for (const kv of String(str || "").split(",")) { const i = kv.indexOf("="); if (i > 0) out[kv.slice(0, i).trim()] = kv.slice(i + 1).trim(); } return out; }
function portsFromPs(portsStr) {
  const out = [];
  for (const part of String(portsStr || "").split(",")) {
    const m = part.trim().match(/^(?:.*:)?(\d+)->(\d+)\/(tcp|udp)$/);
    if (m) out.push({ host: Number(m[1]), container: Number(m[2]), proto: m[3] });
  }
  return out;
}
async function dockerPsLines() {
  const r = await sh(DOCKER_BIN, ["ps", "-a", "--no-trunc", "--format", "{{.Names}}\t{{.Image}}\t{{.State}}\t{{.Ports}}\t{{.Labels}}"], { timeout: 12000 });
  if (!r.ok) return [];
  return String(r.stdout || "").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}
function scanOpenPorts(ports, opts = {}) {
  const timeout = opts.timeout || 120; const conc = Math.max(1, Math.min(opts.concurrency || 96, ports.length || 1));
  return new Promise(resolve => {
    const open = []; let idx = 0; let done = 0;
    const next = () => {
      while (idx < ports.length) {
        const p = ports[idx++];
        tcpOpen(p, timeout).then(ok => { if (ok) open.push(p); if (++done >= ports.length) resolve(open.sort((a, b) => a - b)); else if (idx < ports.length) next(); });
        return;
      }
      if (done >= ports.length) resolve(open.sort((a, b) => a - b));
    };
    for (let i = 0; i < conc; i++) next();
    if (!ports.length) resolve([]);
  });
}
function dropDiscoveredCard(cards, name, result) {
  if (!cards[name]) return;
  delete cards[name];
  try { revokeToken(name); } catch {}
  try { const tools = loadTools(); if (tools[name]) { delete tools[name]; saveTools(tools); } } catch {}
  if (result && Array.isArray(result.removed)) result.removed.push(name);
}
// Called from discoverCards() while holding the cards lock.
async function discoverCardsLocked(cards, state, result, opts = {}) {
  const dockerOk = await dockerAvailable();
  result.docker = dockerOk;
  const claimedPorts = new Set();
  const dockerSeen = new Set();
  const psNames = new Set();
  let psLineCount = 0;
  if (dockerOk) {
    const lines = await dockerPsLines();
    psLineCount = lines.length;
    for (const line of lines) { const n = parsePsLine(line).name; if (n) psNames.add(n); }
    const candidates = [];
    for (const line of lines) {
      const ps = parsePsLine(line);
      if (!ps.name) continue;
      const labels = parseLabels(ps.labels);
      const psPorts = portsFromPs(ps.ports);
      const pubInRange = psPorts.filter(p => inDiscoveryPort(p.host));
      const known = cards[ps.name] || (labels["harmony.card"] ? cards[labels["harmony.card"]] : null);
      if (known && !known.discovered && known.runtime === "docker") continue; // our own managed docker card (e.g. card-docker-node)
      const labelMarked = labels["harmony.managed"] === "true" || labels["harmony.discovered"] === "true" || !!labels["harmony.card"];
      const nameRule = ps.name.match(/^(\d{5})-([a-z0-9][a-z0-9_-]*)$/);
      const nameMarked = !!(nameRule && inDiscoveryPort(Number(nameRule[1])));
      const portMarked = pubInRange.length > 0;
      if (!labelMarked && !nameMarked && !portMarked) continue;
      candidates.push({ ps, labels, psPorts, pubInRange, labelMarked, nameRule, nameMarked, portMarked });
    }
    const infos = await Promise.all(candidates.map(c => dockerInspectEx(c.ps.name)));
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i]; const insp = infos[i]; const info = insp.info;
      if (!info) {
        // Container exists in `docker ps` but inspect failed/timed out (daemon-side hang,
        // seen 2026-12-30 on 20083-prism_minimax: inspect >25s while ps is instant).
        // Never drop the card for this: keep an existing registration as-is, or adopt a
        // minimal registration from ps data (runSpec stays null so recreate refuses
        // instead of rebuilding without the real mounts/env; a later scan with a
        // working inspect fills the full spec in).
        const knownName = cards[cand.ps.name] ? cand.ps.name : (cand.labels["harmony.card"] && cards[cand.labels["harmony.card"]] ? cand.labels["harmony.card"] : null);
        if (knownName) { dockerSeen.add(knownName); result.skipped.push({ name: knownName, reason: "inspect failed (timedOut=" + insp.timedOut + "); kept existing registration" }); continue; }
        if (!cand.nameMarked) { result.skipped.push({ name: cand.ps.name, reason: "inspect failed (timedOut=" + insp.timedOut + "); no <port>-<name> to adopt from ps" }); continue; }
        const cardName = cand.ps.name;
        if (!validName(cardName)) continue;
        const port = Number(cand.nameRule[1]);
        if (!inDiscoveryPort(port)) continue;
        for (const p of cand.pubInRange) claimedPorts.add(p.host);
        const merged = normalizeCard(cardName, {
          name: cardName, port, workspace: workspaceFor(cardName),
          createdAt: nowIso(), type: "container", runtime: "docker",
          llmHub: false, llmProfile: DEFAULT_LLM_PROFILE,
          image: cand.ps.image || null, command: null, cpu_cores: 4,
          extraPorts: extraPortsForDiscovered({ ports: cand.psPorts }, port),
          state: "idle", thinkingLevel: currentThinking(),
          discovered: true, discovery: "docker", runSpec: null,
          discoveredAt: nowIso(),
          lastError: "adopted from docker ps; inspect failed (timedOut=" + insp.timedOut + ")" + (insp.error ? ": " + insp.error : ""),
        });
        cards[cardName] = merged;
        dockerSeen.add(cardName);
        result.added.push(cardName);
        result.details.push({ name: cardName, port, discovery: "docker", image: cand.ps.image || null, inspectFailed: true });
        continue;
      }
      const spec = specFromInspect(info);
      const cname = String(info.Name || cand.ps.name).replace(/^\//, "");
      const labels = (info.Config && info.Config.Labels) || cand.labels;
      const ports = (spec && spec.ports) ? spec.ports : cand.psPorts;
      const pub = ports.filter(p => inDiscoveryPort(p.host));
      for (const p of pub) claimedPorts.add(p.host);
      const nameRule = cname.match(/^(\d{5})-([a-z0-9][a-z0-9_-]*)$/);
      const nameMarked = !!(nameRule && inDiscoveryPort(Number(nameRule[1])));
      const labelMarked = labels["harmony.managed"] === "true" || labels["harmony.discovered"] === "true" || !!labels["harmony.card"];
      const primaryPub = pub.find(p => p.container === SERVICE_PORT) || pub[0] || null;
      let cardName = ""; let port = 0;
      if (labels["harmony.card"] && validName(String(labels["harmony.card"]))) cardName = String(labels["harmony.card"]);
      else if (nameMarked) cardName = cname;
      else {
        const labelPort = Number(labels["harmony.port"]);
        port = (Number.isFinite(labelPort) && inDiscoveryPort(labelPort)) ? labelPort : (primaryPub ? primaryPub.host : 0);
        if (!inDiscoveryPort(port)) continue;
        const suffix = sanitizeNamePart(cname) || "svc";
        cardName = /^\d{5}-/.test(suffix) && inDiscoveryPort(Number(suffix.slice(0, 5))) ? suffix : (port + "-" + suffix.slice(0, 63 - String(port).length - 1));
      }
      if (!validName(cardName)) continue;
      if (nameMarked) {
        const prefix = Number(nameRule[1]);
        const lp = Number(labels["harmony.port"]);
        port = (Number.isFinite(lp) && inDiscoveryPort(lp)) ? lp : prefix;
      } else if (!port) {
        const lp = Number(labels["harmony.port"]);
        port = (Number.isFinite(lp) && inDiscoveryPort(lp)) ? lp : (primaryPub ? primaryPub.host : 0);
      }
      if (!inDiscoveryPort(port)) continue;
      const existing = cards[cardName];
      if (existing && !existing.discovered) continue; // never hijack a harmony-created/native card
      // workspace: prefer a bind mount whose destination is /workspaces/<cardName>
      let ws = existing ? existing.workspace : workspaceFor(cardName);
      for (const b of (spec.binds || [])) { if (b.dest === "/workspaces/" + cardName && b.source) { ws = b.source; break; } }
      // llmHub: keep enabled only while the container env carries this card's current token
      let llmHub = false; let llmProfile = existing ? existing.llmProfile : DEFAULT_LLM_PROFILE;
      const envMap = {}; for (const kv of (spec.env || [])) { const ix = kv.indexOf("="); if (ix > 0) envMap[kv.slice(0, ix)] = kv.slice(ix + 1); }
      const envToken = envMap["HARMONY_LLM_HUB_TOKEN"] || "";
      if (existing && existing.llmHub && envToken && envToken === tokenFor(cardName)) { llmHub = true; llmProfile = existing.llmProfile; }
      const typeFromEnv = String(labels["harmony.type"] || labels["harmony.agent_type"] || (existing && existing.discovered ? existing.type : "") || "container").slice(0, 64);
      const extraPorts = extraPortsForDiscovered(spec, port);
      const merged = normalizeCard(cardName, {
        ...(existing || {}),
        name: cardName, port, workspace: ws,
        createdAt: existing ? existing.createdAt : nowIso(),
        type: typeFromEnv || "container",
        runtime: "docker", llmHub, llmProfile,
        image: spec.image || (existing ? existing.image : null), command: existing ? existing.command : null,
        cpu_cores: existing ? existing.cpu_cores : 4, extraPorts,
        state: existing ? existing.state : "idle",
        thinkingLevel: existing ? existing.thinkingLevel : currentThinking(),
        discovered: true, discovery: "docker", runSpec: spec,
        discoveredAt: existing && existing.discoveredAt ? existing.discoveredAt : nowIso(),
        lastError: null,
      });
      merged.dockerId = info.Id || (existing ? existing.dockerId : null) || null;
      if (!existing) { result.added.push(cardName); result.details.push({ name: cardName, port, discovery: "docker", image: spec.image || null }); }
      else if (existing.discovery !== "docker" || existing.port !== port || existing.dockerId !== merged.dockerId || existing.extraPorts.join(",") !== extraPorts.join(",")) { result.updated.push(cardName); }
      cards[cardName] = merged;
      dockerSeen.add(cardName);
    }
  }
  // prune discovered docker cards whose container is gone (only when docker is available).
  // A container still present in `docker ps` is never pruned, even if inspect
  // hangs/fails (wedged daemon-side container, 2026-12-30 20083-prism_minimax:
  // inspect/logs/kill hang >25s, ps instant; the old inspect-null prune deleted
  // its registration). Empty ps output is treated as a daemon hiccup, not proof
  // every container vanished.
  if (dockerOk && psLineCount > 0) {
    for (const c of Object.values(cards)) {
      if (!c.discovered || c.discovery !== "docker") continue;
      if (dockerSeen.has(c.name)) continue;
      if (psNames.has(c.name)) continue;
      const insp = await dockerInspectEx(c.name);
      if (!insp.info && !insp.timedOut) dropDiscoveredCard(cards, c.name, result);
    }
  }
  // prune port-scanned cards that are now covered by a docker-discovered card or whose port is closed
  for (const c of Object.values(cards)) {
    if (!c.discovered || c.discovery !== "port") continue;
    if (claimedPorts.has(c.port)) { dropDiscoveredCard(cards, c.name, result); continue; }
    if (!(await tcpOpen(c.port, 250))) { dropDiscoveredCard(cards, c.name, result); }
  }
  // prune ignore entries once their port closes (and no docker container publishes it)
  const st2 = loadDiscoveryState();
  for (const [p, rec] of Object.entries(st2.ignored || {})) {
    const pn = Number(p); if (!Number.isFinite(pn) || claimedPorts.has(pn)) continue;
    if (!(await tcpOpen(pn, 200))) { delete st2.ignored[p]; }
  }
  state.ignored = st2.ignored;
  // port scan
  const usedByCards = new Set(Object.values(cards).map(c => Number(c.port)).filter(Boolean));
  for (const p of DISCOVERY_SKIP_PORTS) usedByCards.add(p);
  const scanPorts = [];
  for (const [a, b] of DISCOVERY_RANGES) for (let p = a; p <= b; p++) { if (usedByCards.has(p) || claimedPorts.has(p) || state.ignored[String(p)]) continue; scanPorts.push(p); }
  result.scannedPorts = scanPorts.length;
  const open = await scanOpenPorts(scanPorts, { timeout: 120, concurrency: 96 });
  result.openPorts = open.length;
  for (const port of open) {
    const probe = await httpProbe(port, "/health", 900);
    if (!probe.ok) { result.openNoHealth.push(port); continue; }
    const j = probe.json || {};
    const rawName = typeof j.card === "string" ? j.card : (typeof j.name === "string" ? j.name : (typeof j.container_name === "string" ? j.container_name : ""));
    let svc = sanitizeNamePart(rawName);
    let cardName;
    const prefix = String(port) + "-";
    if (svc && svc.startsWith(prefix) && validName(svc)) cardName = svc;
    else if (svc) cardName = port + "-" + svc.slice(0, 63 - prefix.length).replace(/-+$/, "");
    else cardName = port + "-svc";
    if (!validName(cardName)) cardName = port + "-svc";
    const existing = cards[cardName];
    if (existing && !existing.discovered) { result.skipped.push({ name: cardName, port, reason: "name belongs to an existing non-discovered card" }); continue; }
    const typeFromHealth = String(j.harmony_type || j.agent_type || j.type || "").trim().slice(0, 64);
    const type = /^[a-zA-Z0-9@._-]{1,64}$/.test(typeFromHealth) ? typeFromHealth : (existing && existing.discovered ? existing.type : "container");
    const merged = normalizeCard(cardName, {
      ...(existing || {}),
      name: cardName, port,
      workspace: existing ? existing.workspace : workspaceFor(cardName),
      createdAt: existing ? existing.createdAt : nowIso(),
      type, runtime: "docker",
      llmHub: existing ? existing.llmHub : false,
      llmProfile: existing ? existing.llmProfile : DEFAULT_LLM_PROFILE,
      image: existing ? existing.image : null, command: existing ? existing.command : null,
      cpu_cores: existing ? existing.cpu_cores : 4, extraPorts: [],
      state: existing ? existing.state : "idle",
      thinkingLevel: existing ? existing.thinkingLevel : currentThinking(),
      discovered: true, discovery: "port", runSpec: existing ? existing.runSpec : null,
      discoveredAt: existing && existing.discoveredAt ? existing.discoveredAt : nowIso(),
    });
    if (!existing) { result.added.push(cardName); result.details.push({ name: cardName, port, discovery: "port", image: null }); }
    else if (existing.discovery !== "port" || existing.port !== port) { result.updated.push(cardName); }
    cards[cardName] = merged;
  }
  return result;
}
async function discoverCards(opts = {}) {
  return await withLock(async () => {
    const state = loadDiscoveryState();
    if (opts.clearIgnore) state.ignored = {};
    const cards = loadCards();
    const result = { at: nowIso(), reason: opts.reason || "manual", docker: false, added: [], updated: [], removed: [], skipped: [], details: [], openNoHealth: [], scannedPorts: 0, openPorts: 0, error: null };
    try { await discoverCardsLocked(cards, state, result, opts); }
    catch (e) { result.error = String(e && e.message || e); }
    state.lastScanAt = result.at;
    state.lastResult = { at: result.at, reason: result.reason, docker: result.docker, added: result.added, updated: result.updated, removed: result.removed, skipped: result.skipped, scannedPorts: result.scannedPorts, openPorts: result.openPorts, openNoHealth: result.openNoHealth, error: result.error };
    saveDiscoveryState(state);
    saveCards(cards);
    return result;
  }, opts.lockTimeout || 8000);
}

// ---------- native lifecycle ----------
async function spawnNative(card, token) {
  ensureDirs();
  fs.mkdirSync(card.workspace, { recursive: true });
  appendLog(logFile(card.name), "[" + tag() + "] [hub] start native card " + card.name + " port=" + card.port + " llmHub=" + card.llmHub + " profile=" + (card.llmHub ? card.llmProfile : "-") + " thinking=" + (card.thinkingLevel || currentThinking()));
  const logFd = fs.openSync(logFile(card.name), "a");
  // Native custom command (runCommand, 2026-12-20): resolve relative script args against the card workspace
  // so the process cmdline contains the card name (alive checks) and the app runs from its own slot.
  let cmd = NODE_BIN;
  let args = [path.join(ROOT, "card.js"), card.name, String(card.port), card.workspace];
  let cwd = ROOT;
  if (Array.isArray(card.runCommand) && card.runCommand.length) {
    cmd = String(card.runCommand[0]);
    args = card.runCommand.slice(1).map(a => {
      try { if (!/^[\\/\\-]/.test(a) && fs.existsSync(path.join(card.workspace, a))) return path.join(card.workspace, a); } catch {}
      return a;
    });
    cwd = card.workspace;
  }
  const child = spawn(cmd, args, {
    detached: true, stdio: ["ignore", logFd, logFd], env: baseEnv(nativeEnv(card, token)), cwd,
  });
  child.unref();
  fs.closeSync(logFd);
  card.pid = child.pid;
  return child.pid;
}
async function stopNative(card) {
  const pid = card.pid;
  if (pid && await nativeProcessAlive(card)) {
    try { process.kill(pid, "SIGTERM"); } catch {}
    for (let i = 0; i < 20; i++) { if (!pidAlive(pid)) break; await sleep(100); }
    if (pidAlive(pid)) { try { process.kill(pid, "SIGKILL"); } catch {} await sleep(150); }
  }
  card.pid = null;
}

// Force-recreate the runtime (native: respawn; docker: rm + run) with current env.
async function applyCard(card, opts = {}) {
  const token = card.llmHub ? (tokenFor(card.name) || rotateToken(card.name, card.llmProfile)) : null;
  // Discovered cards are recreated from the runSpec snapshot captured at discovery (never from card.image/command).
  if (card.discovered) {
    if (card.discovery !== "docker" || !card.runSpec) {
      const e = new Error(card.discovery === "port" ? "external (port-discovered) card: cannot recreate/toggle; run it as a managed container (<port>-<name> / label harmony.managed=true) or recreate it yourself" : "discovered card has no container run spec; cannot recreate");
      e.status = 409; throw e;
    }
    const run = await dockerRunFromSpec(card, token);
    if (!run.ok) { const e = new Error(run.error || "docker run failed"); e.status = 502; throw e; }
    card.dockerId = run.id || card.dockerId;
    return await waitCardReady(card, 30000);
  }
  const prevThinking = card.thinkingLevel;
  card.thinkingLevel = currentThinking();
  if (card.runtime === "docker") {
    const ok = await ensureDocker();
    if (!ok) { card.thinkingLevel = prevThinking; const e = new Error("docker/colima unavailable; cannot start docker card"); e.status = 503; throw e; }
    fs.mkdirSync(path.join(card.workspace, "data"), { recursive: true });
    try { fs.chmodSync(path.join(card.workspace, "data"), 0o777); } catch {}
    const run = await dockerRunCard(card, token);
    if (!run.ok) { card.thinkingLevel = prevThinking; const e = new Error(run.error || "docker run failed"); e.status = 502; throw e; }
    card.dockerId = run.id || card.dockerId;
    return await waitCardReady(card, 30000);
  }
  await stopNative(card);
  fs.mkdirSync(card.workspace, { recursive: true });
  await spawnNative(card, token);
  return await waitCardReady(card, 10000);
}

// Restart: native always respawns; docker restarts in place unless env drifted (then recreated).
async function restartCard(card) {
  const token = card.llmHub ? (tokenFor(card.name) || rotateToken(card.name, card.llmProfile)) : null;
  if (card.discovered) {
    if (card.discovery !== "docker" || !(await dockerAvailable())) {
      const e = new Error(card.discovery === "port" ? "external (port-discovered) card: restart is not supported; restart the process/container yourself and harmony will re-discover it" : "docker unavailable; cannot restart discovered card");
      e.status = card.discovery === "port" ? 409 : 503; throw e;
    }
    const info = await dockerInspect(card.name);
    if (info) {
      const r = await sh(DOCKER_BIN, ["restart", card.name], { timeout: 30000 });
      if (!r.ok) { const e = new Error((r.stderr || "docker restart failed").trim().slice(0, 400)); e.status = 502; throw e; }
      card.dockerId = info.Id || card.dockerId;
    } else if (card.runSpec) {
      const run = await dockerRunFromSpec(card, token);
      if (!run.ok) { const e = new Error(run.error || "docker run failed"); e.status = 502; throw e; }
      card.dockerId = run.id || card.dockerId;
    } else { const e = new Error("discovered container is missing and has no run spec"); e.status = 404; throw e; }
    return await waitCardReady(card, 30000);
  }
  if (card.runtime === "docker") {
    const ok = await ensureDocker();
    if (!ok) { const e = new Error("docker/colima unavailable"); e.status = 503; throw e; }
    const info = await dockerInspect(card.name);
    const prevThinking = card.thinkingLevel;
    card.thinkingLevel = currentThinking();
    const labels = (info && info.Config && info.Config.Labels) || {};
    if (info && labels["harmony.managed"] !== "true") {
      card.thinkingLevel = prevThinking; const e = new Error("docker container name is used by a non-harmony container"); e.status = 409; throw e;
    }
    if (info && await dockerEnvMatches(card, token)) {
      const r = await sh(DOCKER_BIN, ["restart", card.name], { timeout: 30000 });
      if (!r.ok) { card.thinkingLevel = prevThinking; const e = new Error((r.stderr || "docker restart failed").trim().slice(0, 400)); e.status = 502; throw e; }
      card.dockerId = info.Id || card.dockerId;
    } else {
      const run = await dockerRunCard(card, token);
      if (!run.ok) { card.thinkingLevel = prevThinking; const e = new Error(run.error || "docker run failed"); e.status = 502; throw e; }
      card.dockerId = run.id || card.dockerId;
    }
    return await waitCardReady(card, 30000);
  }
  card.thinkingLevel = currentThinking();
  await stopNative(card);
  await spawnNative(card, token);
  return await waitCardReady(card, 10000);
}

async function removeRuntime(card) {
  if (card.discovered && card.runtime === "docker") {
    if (card.discovery === "docker" && await dockerAvailable()) {
      const info = await dockerInspect(card.name);
      if (info) {
        const r = await sh(DOCKER_BIN, ["rm", "-f", card.name], { timeout: 20000 });
        if (!r.ok) { ignorePort(card.port, card.name, "delete-failed"); return { removed: false, warning: (r.stderr || "docker rm failed").trim().slice(0, 300) }; }
      }
      return { removed: true };
    }
    ignorePort(card.port, card.name, "deleted");
    return { removed: true, warning: card.discovery === "port" ? "port-scanned external card: unregistered and ignored (the external process itself was not killed; port closed -> ignore auto-clears)" : "docker unavailable: unregistered and ignored; container left as-is" };
  }
  if (card.runtime === "docker") {
    if (await dockerAvailable()) {
      const info = await dockerInspect(card.name);
      if (info) {
        const labels = (info.Config && info.Config.Labels) || {};
        if (labels["harmony.managed"] !== "true") return { removed: false, warning: "container is not managed by harmony; left untouched" };
        const r = await sh(DOCKER_BIN, ["rm", "-f", card.name], { timeout: 20000 });
        if (!r.ok) return { removed: false, warning: (r.stderr || "docker rm failed").trim().slice(0, 300) };
      }
      return { removed: true };
    }
    return { removed: false, warning: "docker/colima is not running; container (if any) remains stopped" };
  }
  await stopNative(card);
  return { removed: true };
}

// Supervisor entrypoints (called by ensure-cards.js under the lock).
async function ensureNativeCard(card) {
  if (await nativeProcessAlive(card)) return { action: "running", pid: card.pid };
  if (await tcpOpen(card.port, 300)) return { action: "port-in-use" };
  if (card.llmHub) { if (!tokenFor(card.name)) rotateToken(card.name, card.llmProfile); } else { revokeToken(card.name); }
  ensureWorkspace(card, { seedCardJs: false });
  card.thinkingLevel = currentThinking();
  await spawnNative(card, card.llmHub ? tokenFor(card.name) : null);
  const st = await waitCardReady(card, 8000);
  return { action: "started", pid: card.pid, status: st.status, health: st.health };
}
async function ensureDockerCard(card) {
  if (card.discovered) return { action: "discovered-skipped" }; // discovered cards are owned by the discovery adapter, never (re)created here
  if (!(await dockerAvailable())) return { action: "docker-unavailable" };
  const info = await dockerInspect(card.name);
  if (!info) {
    if (card.llmHub) { if (!tokenFor(card.name)) rotateToken(card.name, card.llmProfile); } else { revokeToken(card.name); }
    ensureWorkspace(card, { seedHarness: true });
    card.thinkingLevel = currentThinking();
    const run = await dockerRunCard(card, card.llmHub ? tokenFor(card.name) : null);
    if (!run.ok) return { action: "failed", error: run.error };
    card.dockerId = run.id || card.dockerId;
    const st = await waitCardReady(card, 25000);
    return { action: "started", status: st.status, health: st.health };
  }
  const labels = (info.Config && info.Config.Labels) || {};
  if (labels["harmony.managed"] !== "true") return { action: "foreign-container" };
  if (info.State && info.State.Running) return { action: "running" };
  const r = await sh(DOCKER_BIN, ["start", card.name], { timeout: 20000 });
  if (!r.ok) return { action: "failed", error: (r.stderr || "docker start failed").trim().slice(0, 300) };
  const st = await waitCardReady(card, 15000);
  return { action: "restarted", status: st.status, health: st.health };
}

// ---------- logs ----------
async function getLogs(card, tail = 200) {
  const n = Math.max(1, Math.min(1000, Number(tail) || 200));
  const parts = [];
  if (card.runtime === "docker" && !(card.discovered && card.discovery === "port")) {
    if (inspectWedged(card.name)) { const p = readTailLines(logFile(card.name), n); if (p.trim()) parts.push(p.trim()); }
    else if (await dockerAvailable()) { const r = await dockerLogs(card.name, n); if (r && r.trim()) parts.push(r.trim()); }
    else if (!card.discovered) parts.push("[hub] docker/colima not running; container logs unavailable");
    else { const p = readTailLines(logFile(card.name), n); if (p.trim()) parts.push(p.trim()); }
  } else {
    const p = readTailLines(logFile(card.name), n); if (p.trim()) parts.push(p.trim());
  }
  const chat = readTailLines(chatLogFile(card.name), n); if (chat.trim()) parts.push(chat.trim());
  const at = readTailLines(path.join(card.workspace, "logs", "agent_tui.log"), n); if (at.trim()) parts.push(at.trim());
  return parts.join("\n");
}
async function getLogsFull(card) {
  const parts = [];
  if (card.runtime === "docker" && !(card.discovered && card.discovery === "port")) {
    if (inspectWedged(card.name)) { const p = readAll(logFile(card.name)); if (p.trim()) parts.push(p.trim()); }
    else if (await dockerAvailable()) { const r = await dockerLogs(card.name, null); if (r && r.trim()) parts.push(r.trim()); }
    else if (card.discovered) { const p = readAll(logFile(card.name)); if (p.trim()) parts.push(p.trim()); }
  } else { const p = readAll(logFile(card.name)); if (p.trim()) parts.push(p.trim()); }
  const chat = readAll(chatLogFile(card.name)); if (chat.trim()) parts.push(chat.trim());
  const at = readAll(path.join(card.workspace, "logs", "agent_tui.log")); if (at.trim()) parts.push(at.trim());
  return parts.join("\n");
}

// ---------- git (host-side on the workspace; works for native and docker because the workspace is bind-mounted) ----------
async function git(card, args) { return sh(GIT_BIN, ["-C", card.workspace, ...args], { timeout: 20000, env: { GIT_TERMINAL_PROMPT: "0" } }); }
async function gitCommits(card) {
  if (!fs.existsSync(card.workspace)) return { error: "workspace not found" };
  const head = await git(card, ["rev-parse", "--short", "HEAD"]);
  if (!head.ok) return { error: "项目不是 git 仓库" };
  const current = (head.stdout || "").trim();
  const log = await git(card, ["log", "--format=%h|%H|%ad|%s", "--date=short", "-20"]);
  const commits = [];
  for (const line of (log.stdout || "").split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("|");
    if (parts.length < 4) continue;
    const hash = parts[0], full = parts[1], date = parts[2], msg = parts.slice(3).join("|");
    commits.push({ hash, hash_full: full, message: "[" + date + "] " + msg, is_current: hash === current ? "✓" : "" });
  }
  let remoteUrl = ""; const rem = await git(card, ["remote", "get-url", "origin"]); if (rem.ok) remoteUrl = (rem.stdout || "").trim();
  return { commits, remote_compliant: null, remote_repo: remoteUrl ? remoteUrl.replace(/\.git$/, "").split(/[/:]/).pop() : "", remote_url: remoteUrl, current };
}
async function gitInit(card) {
  fs.mkdirSync(card.workspace, { recursive: true });
  const head = await git(card, ["rev-parse", "--is-inside-work-tree"]);
  if (head.ok && (head.stdout || "").trim() === "true") return { ok: true, already: true, message: "already a git repository" };
  const steps = [];
  const init = await git(card, ["init"]); steps.push((init.stdout || init.stderr || "").trim());
  if (!init.ok) return { error: (init.stderr || "git init failed").trim().slice(0, 500) };
  await git(card, ["config", "user.email", "harmony@local"]);
  await git(card, ["config", "user.name", "harmony"]);
  const add = await git(card, ["add", "-A"]); if (add.stderr && add.stderr.trim()) steps.push(add.stderr.trim().slice(0, 300));
  const commit = await git(card, ["commit", "-m", "init: " + card.name + " workspace"]);
  steps.push((commit.stdout || commit.stderr || "").trim().slice(0, 500));
  return { ok: true, output: steps.filter(Boolean).join("\n"), commit: commit.ok };
}
async function gitReset(card, hash, hard) {
  if (hash === "__FORK__" || hash === "__FORK_TOOL__") return { error: "fork is not supported in Harmony (each card is an independent workspace)" };
  if (!/^[0-9a-fA-F]{4,40}$/.test(String(hash || ""))) return { error: "invalid commit hash" };
  const action = hard ? ["reset", "--hard", hash] : ["checkout", hash];
  const r = await git(card, action);
  if (!r.ok) return { error: (r.stdout || r.stderr || "git " + action.join(" ") + " failed").trim().slice(0, 600) };
  return { ok: true, mode: hard ? "hard_reset" : "checkout", git_output: ((r.stdout || "") + (r.stderr || "")).trim() };
}

// ---------- best-effort container console ----------
async function runExec(card, cmd) {
  if (card.discovered && card.discovery === "port") return { ok: false, available: false, error: "external (port-discovered) card: no container to exec." };
  if (card.runtime !== "docker") return { ok: false, available: false, error: "native 卡片是宿主进程，没有容器 shell；完整 SSH 终端需 hub-ssh/cardlet（尚未接入）。" };
  if (!(await dockerAvailable())) return { ok: false, available: false, error: "docker/colima 未运行。" };
  const info = await dockerInspect(card.name);
  if (!info || !(info.State && info.State.Running)) return { ok: false, available: false, error: "容器未运行。" };
  const r = await sh(DOCKER_BIN, ["exec", card.name, "/bin/sh", "-c", cmd], { timeout: 20000 });
  const output = [r.stdout, r.stderr].filter(Boolean).join("\n").trim();
  if (!r.ok && /executable file not found|no such file or directory|OCI runtime exec failed|not found in \$PATH/i.test(r.stderr || "")) {
    return { ok: false, available: false, error: "该镜像内没有 /bin/sh（任意镜像不保证 shell）；hub 不依赖镜像内 shell，健康检查/日志/重启/llmHub 注入均不受影响。", output };
  }
  return { ok: r.ok, available: true, exitCode: r.code, output };
}

module.exports = {
  ROOT, WORKSPACES, LOGS, ARCHIVE, STATE_DIR, CHAT_DIR, NODE_BIN, DOCKER_BIN, COLIMA_BIN, GIT_BIN,
  DEFAULT_DOCKER_IMAGE, NATIVE_HUB_URL, DOCKER_HUB_URL, DEFAULT_LLM_PROFILE, SERVICE_PORT, THINKING_LEVELS, THINKING_LABELS,
  validName, validateName, ensureDirs, baseEnv, nowIso, tag, sleep, readJson, writeJson, sh, withLock,
  defaultThinking, normalizeCard, loadCards, saveCards,
  loadTokens, saveTokens, tokenFor, rotateToken, revokeToken, cardByToken,
  loadTools, saveTools, isRegistered,
  currentThinking, setThinking, thinkingInfo,
  logFile, chatLogFile, chatFile, readTailLines, readAll, appendLog, loadChat, saveChat, clearChat, archiveFile,
  workspaceFor, ensureWorkspace, readClaudeAgent, writeClaudeAgent,
  httpProbe, tcpOpen, pidAlive, nativeProcessAlive, cardStatus, waitCardReady,
  dockerAvailable, ensureDocker, hostCpuCount, dockerInspect, dockerLogs, dockerEnv, nativeEnv, dockerEnvMatches, dockerRunCard,
  spawnNative, stopNative, applyCard, restartCard, removeRuntime, ensureNativeCard, ensureDockerCard,
  getLogs, getLogsFull, git, gitCommits, gitInit, gitReset, runExec,
  HARNESS_PORT_START, HARNESS_PORT_END, LEGACY_PORT_START, LEGACY_PORT_END, DISCOVERY_RANGES, DISCOVERY_SKIP_PORTS,
  inDiscoveryPort, sanitizeNamePart, specFromInspect, dockerRunArgsFromSpec, dockerRunFromSpec, discoveryRules,
  loadDiscoveryState, saveDiscoveryState, ignorePort, clearIgnored, scanOpenPorts, discoverCards, dockerPsLines,
};
