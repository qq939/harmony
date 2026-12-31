"use strict";
// Harmony hub: harness-compatible /api/* + /hub/v1/*, UI serving, llm-hub gateway, card orchestration.
// Card runtime details live in cards.js (native process / docker container, persisted state).
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const rt = require("./cards.js");
const frpc = require("./frpc.js");

const ROOT = rt.ROOT;
const WORKSPACES = rt.WORKSPACES;
const PORT = Number(process.env.HUB_PORT || 19080);
const EDGE_PORT = Number(process.env.EDGE_PORT || 8443);
const DEFAULT_DOMAINS = ["harmony.lvh.me", "harmony.dimond.top"];
const PRIMARY_DOMAIN = (process.env.HARMONY_DOMAIN || "harmony.lvh.me").toLowerCase();
const DOMAINS = Array.from(new Set((((process.env.HARMONY_DOMAINS || DEFAULT_DOMAINS.join(",")) + "," + PRIMARY_DOMAIN).split(",").map(s => s.trim().toLowerCase()).filter(Boolean))));
const DOMAIN = PRIMARY_DOMAIN;
const TLS_DOMAINS = new Set((process.env.HARMONY_TLS_DOMAINS || "harmony.dimond.top").split(",").map(s => s.trim().toLowerCase()).filter(Boolean));
const UI_DIR = path.join(ROOT, "ui");
// Optional hub-side control auth. Empty (default) = off, matching the old Harmony MVP / edge-auth deployment.
// Set HARMONY_CONTROL_TOKEN=agent to require ?token= / X-Control-Token / Authorization: Bearer / ctl_token cookie,
// exactly like the live harness (card-facing /api/llm-hub/ask keeps its own per-card token auth).
const CONTROL_TOKEN = String(process.env.HARMONY_CONTROL_TOKEN || "CHANGE_ME").trim();
// Harness parity: exactly the three types shown by the live harness /api/agent-types.
// (The server still tolerates legacy explicit {type:"container", image, runtime, command} for scripts/agents,
//  but the UI never offers image/runtime/command; normal creation uses the default native card logic.)
const AGENT_TYPES = [
  { value: "container", label: "容器卡片" },
  { value: "native", label: "native卡片" },
];

// ---------- LLM profiles (harness-llm-gateway equivalent) ----------
// 2026-12-24 用户指示：只保留 harmony-llm（已有配置），其余旧 profile（qwen38local/ai4090 旧本地/deepseek/webqwen）删除；
// 并同步 DSH (deepseek-harness) 的 llm-pi-ai providers（ai4090/gpu/mac/minimax-cn，harmony-llm 已有不重复配置）。
const LLM_PROFILES = {
  // harmony-llm: harmony 基础 LLM 组件（llama.cpp/Strata 双引擎，单激活；base_url/model 由 applyHarmonyModel() 动态切换）
  "harmony-llm": {
    label: "harmony-llm",
    base_url: process.env.HARMONY_LLM_HARMONY_LLM_BASE_URL || "http://host.docker.internal:27843/v1",
    model: process.env.HARMONY_LLM_HARMONY_LLM_MODEL || "qwen4-35b-a3b-balanced",
    api_key: process.env.HARMONY_LLM_HARMONY_LLM_KEY || (process.env.HARMONY_ENGINE_KEY || "CHANGE_ME"),
  },
  // ---- 以下 4 个与 DSH (deepseek-harness) llm-pi-ai providers 同步（2026-12-24）----
  // ai4090: DSH provider ai4090（qwen4-35b-a3b-compact，OpenAI /v1）
  ai4090: {
    label: "ai4090",
    base_url: process.env.HARMONY_LLM_AI4090_BASE_URL || "http://ai4090.dimond.top/v1",
    model: process.env.HARMONY_LLM_AI4090_MODEL || "qwen4-35b-a3b-compact",
    api_key: process.env.HARMONY_LLM_AI4090_KEY || (process.env.HARMONY_ENGINE_KEY || "CHANGE_ME"),
  },
  // gpu: DSH provider gpu（qwen4-35b-a3b-compact，OpenAI /v1）
  gpu: {
    label: "gpu",
    base_url: process.env.HARMONY_LLM_GPU_BASE_URL || "https://gpu.dimond.top/v1",
    model: process.env.HARMONY_LLM_GPU_MODEL || "qwen4-35b-a3b-compact",
    api_key: process.env.HARMONY_LLM_GPU_KEY || (process.env.HARMONY_ENGINE_KEY || "CHANGE_ME"),
  },
  // mac: DSH provider mac（meta/muse-glimmer-1.5，OpenAI /v1，多模态）
  mac: {
    label: "mac",
    base_url: process.env.HARMONY_LLM_MAC_BASE_URL || "https://mac.dimond.top/v1",
    model: process.env.HARMONY_LLM_MAC_MODEL || "meta/muse-glimmer-1.5",
    api_key: process.env.HARMONY_LLM_MAC_KEY || (process.env.HARMONY_ENGINE_KEY || "CHANGE_ME"),
  },
  // minimax-cn: DSH provider minimax-cn（MiniMax-M3.1-Flash，Anthropic /anthropic）
  "minimax-cn": {
    label: "minimax-cn",
    base_url: process.env.HARMONY_LLM_MINIMAX_BASE_URL || "https://api.minimaxi.com/anthropic",
    model: process.env.HARMONY_LLM_MINIMAX_MODEL || "MiniMax-M3.1-Flash",
    api_key: process.env.HARMONY_LLM_MINIMAX_CN_KEY || "CHANGE_ME",
  },
  // deepseek-v4.1-flash: DeepSeek official Anthropic endpoint (actual API model id is deepseek-flash)
  "deepseek-v4.1-flash": {
    label: "deepseek-v4.1-flash",
    base_url: process.env.HARMONY_LLM_DEEPSEEK_V41_FLASH_BASE_URL || "https://api.deepseek.com/anthropic",
    model: process.env.HARMONY_LLM_DEEPSEEK_V41_FLASH_MODEL || "deepseek-flash",
    api_key: process.env.HARMONY_LLM_DEEPSEEK_V41_FLASH_KEY || "CHANGE_ME",
  },
};
const LLM_STATE = path.join(rt.STATE_DIR, "llm-profile.json");
// ---------- harmony-llm models (2026-12-22): one profile "harmony-llm", model chosen in the LLM dashboard ----------
const HARMONY_LLM_MODELS = {
  "Muse-Glimmer-30B": { label: "Muse-Glimmer-30B (llama.cpp)", base_url: "http://host.docker.internal:27843/v1", model: "meta-models/Muse-Glimmer-30B", engine: "llama", gguf: "/models/models/meta-models/Muse-Glimmer-30B/Muse-Glimmer-30B-KQuant-Dynamic-Q4_K_XL.gguf", mmproj: "/models/models/meta-models/Muse-Glimmer-30B/mmproj-Muse-Glimmer-30B-Q4_K_M.gguf", api_key: process.env.HARMONY_ENGINE_KEY || "CHANGE_ME" },
  "Muse-Glimmer-30B-Q4KM": { label: "Muse-Glimmer-30B Q4_K_M (llama.cpp)", base_url: "http://host.docker.internal:27843/v1", model: "meta-models/Muse-Glimmer-30B", engine: "llama", gguf: "/models/models/meta-models/Muse-Glimmer-30B/Muse-Glimmer-30B-KQuant-17GB-Q4_K_M.gguf", mmproj: "/models/models/meta-models/Muse-Glimmer-30B/mmproj-Muse-Glimmer-30B-Q4_K_M.gguf", ctx: 4096, extra: "-ngl 99 -fa on -np 1 -b 512 -ub 256 -ctk q8_0 -ctv q8_0 --no-mmproj-offload --temp 1.0 --top-p 0.95 --top-k 64", api_key: process.env.HARMONY_ENGINE_KEY || "CHANGE_ME" },
  "Qwen4-35B-A3B": { label: "Qwen4-35B-A3B (Strata)", base_url: "http://host.docker.internal:27845/v1", model: "qwen4-35b-a3b", engine: "strata", api_key: process.env.HARMONY_ENGINE_KEY || "CHANGE_ME" },
};
function llamaServerCmdFor(d) { return "/app/llama-server -m " + d.gguf + (d.mmproj ? " --mmproj " + d.mmproj : "") + (d.draft ? " -md " + d.draft + " -ngld 99" : "") + " --host 0.0.0.0 --port 8080 -c " + (d.ctx || 32768) + " --jinja --alias " + d.model + " --api-key " + (d.api_key || (process.env.HARMONY_ENGINE_KEY || "CHANGE_ME")) + " --metrics" + (d.extra ? " " + d.extra : ""); }
const HARMONY_LLM_ENGINES = {
  llama: { container: "harmony-llama", port: 27843, image: "ghcr.io/ggml-org/llama.cpp:server-cuda" },
  strata: { container: "harmony-strata", port: 27845, image: "harmony-strata:0.2.35-cuda13" },
};
const LLM_PAGECACHE_DROP_PY = "import os,sys\nfor p in sys.argv[1:]:\n try:\n  f=os.open(p,os.O_RDONLY); os.posix_fadvise(f,0,0,os.POSIX_FADV_DONTNEED); os.close(f)\n except Exception as e: print('skip',p,e)\n";
async function llmDropPagecache(d) {
  const paths = [d && d.gguf, d && d.mmproj].filter(Boolean);
  if (!paths.length) return false;
  await new Promise(r => setTimeout(r, 1500));
  try {
    const r = await rt.sh(rt.DOCKER_BIN, ["exec", HARMONY_LLM_ENGINES.llama.container, "python3", "-c", LLM_PAGECACHE_DROP_PY, ...paths], { timeout: 30000 });
    if (r.ok) console.log("[harmony] llm page cache dropped"); else console.error("[harmony] llm page cache drop failed", String(r.stderr || "").slice(0,300));
    return r.ok;
  } catch (e) { console.error("[harmony] llm page cache drop error", String((e && e.message) || e)); return false; }
}
const LLM_ENGINE_FILE = path.join(rt.STATE_DIR, "llm-engine.json");
function activeEngine() { try { return JSON.parse(fs.readFileSync(LLM_ENGINE_FILE, "utf8")).engine || "llama"; } catch { return "llama"; } }
function setActiveEngine(e) { try { fs.writeFileSync(LLM_ENGINE_FILE, JSON.stringify({ engine: e, updatedAt: new Date().toISOString() })); } catch {} }
const LLM_RUNNING_FILE = path.join(rt.STATE_DIR, "llm-running.json");
function readLlmRunning() { try { return JSON.parse(fs.readFileSync(LLM_RUNNING_FILE, "utf8")); } catch { return null; } }
function writeLlmRunning(o) { try { fs.writeFileSync(LLM_RUNNING_FILE, JSON.stringify(o)); } catch {} }
const LLM_MODEL_FILE = path.join(rt.STATE_DIR, "llm-model.json");
const LLM_ACTIVE_FILE = path.join(rt.STATE_DIR, "llm-active-card.json");
function setActiveTarget(target) {
  const t = String(target || "").trim();
  if (!t) return;
  try { fs.writeFileSync(LLM_ACTIVE_FILE, JSON.stringify({ target: t, updatedAt: new Date().toISOString() }, null, 2) + "\n"); } catch {}
}
function readActiveTarget() {
  try { return String(JSON.parse(fs.readFileSync(LLM_ACTIVE_FILE, "utf8")).target || ""); } catch { return ""; }
}
let llmModelKey = "Muse-Glimmer-30B";
try { const _mj = JSON.parse(fs.readFileSync(LLM_MODEL_FILE, "utf8")); if (HARMONY_LLM_MODELS[_mj.model]) llmModelKey = _mj.model; } catch {}
function harmonyModel() { return HARMONY_LLM_MODELS[llmModelKey] || HARMONY_LLM_MODELS["Muse-Glimmer-30B"]; }
function applyHarmonyModel() { const d = harmonyModel(); const p = LLM_PROFILES["harmony-llm"]; if (p) { p.base_url = d.base_url; p.model = d.model; p.label = "harmony-llm"; } }
function selectLlmModel(key) {
  if (!HARMONY_LLM_MODELS[key]) return false;
  llmModelKey = key;
  try { fs.writeFileSync(LLM_MODEL_FILE, JSON.stringify({ model: key, updatedAt: new Date().toISOString() }, null, 2) + "\n"); } catch {}
  applyHarmonyModel();
  return true;
}
// 模型卡片：20087=Muse、20088=Qwen4；其他卡片走各自卡内的权重接口。
const LLM_CARD_MODELS = { "20087-muse": "Muse-Glimmer-30B", "20088-qwen4": "Qwen4-35B-A3B", "20090-muse-q4km": "Muse-Glimmer-30B-Q4KM" };
function llmCardModel(name) {
  const s = String(name || "");
  if (LLM_CARD_MODELS[s]) return LLM_CARD_MODELS[s];
  if (/muse/i.test(s)) return "Muse-Glimmer-30B";
  if (/qwen/i.test(s)) return "Qwen4-35B-A3B";
  return null;
}
async function llmUnloadOtherWeights(keepEngine, keepCard) {
  // 单活：加载一个模型/卡片前，先卸载其他引擎和其他视频卡的权重；容器保持 Up。
  if (keepEngine !== "llama") {
    const oldRun = readLlmRunning();
    try { await rt.sh(rt.DOCKER_BIN, ["exec", "harmony-llama", "sh", "-c", "pkill -TERM -x llama-server || true"], { timeout: 20000 }); } catch {}
    try { await llmDropPagecache((oldRun && HARMONY_LLM_MODELS[oldRun.model]) || harmonyModel()); } catch {}
  }
  if (keepEngine !== "strata") {
    try { await fetch("http://host.docker.internal:27845/health", { signal: AbortSignal.timeout(1500) }); await fetch("http://host.docker.internal:27845/unload", { method: "POST", headers: { authorization: "Bearer " + (process.env.HARMONY_ENGINE_KEY || "CHANGE_ME"), "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(15000) }); } catch {}
  }
  let cards = {}; try { cards = rt.loadCards(); } catch {}
  for (const c of Object.values(cards)) {
    if (c.name === keepCard || !(Number(c.port) >= 20083 && Number(c.port) <= 20086)) continue;
    try {
      await fetch("http://host.docker.internal:" + Number(c.port) + "/api/offload", { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(20000) });
    } catch {}
  }
}
async function llmCardWeightAction(card, action) {
  const base = "http://host.docker.internal:" + Number(card.port || 0);
  const paths = action === "unload"
    ? ["/api/weights/unload", "/api/offload", "/api/model/unload"]
    : ["/api/weights/load", "/api/model/load", "/api/load", "/api/on"];
  for (const pathname of paths) {
    try {
      const r = await fetch(base + pathname, { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(20000) });
      if (r.status === 404 || r.status === 405) continue;
      let body = null; try { body = await r.json(); } catch {}
      return { ok: r.ok, card: card.name, action, via: pathname, status: r.status, body };
    } catch (e) { return { ok: false, card: card.name, action, via: pathname, error: String((e && e.message) || e) }; }
  }
  return { ok: false, card: card.name, action, error: "card has no weight endpoint" };
}

// ---------- LLM dashboard container-card switch (2026-12-29) ----------
// 选中某张容器卡片后：docker start 新卡 → 加载权重 → ready(绿灯) → 其他 docker 卡片 docker stop。
const LLM_SWITCH_FILE = path.join(rt.STATE_DIR, "llm-switch.json");
let llmSwitchState = null;
let llmSwitchSeq = 0;
function llmSleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function llmSetSwitchState(next) {
  llmSwitchState = next || null;
  if (llmSwitchState) llmSwitchState.updatedAt = new Date().toISOString();
  try {
    if (llmSwitchState) fs.writeFileSync(LLM_SWITCH_FILE, JSON.stringify(llmSwitchState, null, 2) + "\n");
    else { try { fs.unlinkSync(LLM_SWITCH_FILE); } catch {} }
  } catch {}
}
// ---------- per-card docker-start -> load-complete timing stats (2026-12-29) ----------
const LLM_LOAD_STATS_FILE = path.join(rt.STATE_DIR, "llm-load-stats.json");
function llmLoadStatsRead() { try { const j = JSON.parse(fs.readFileSync(LLM_LOAD_STATS_FILE, "utf8")); return (j && typeof j === "object") ? j : {}; } catch { return {}; } }
function llmLoadStatsRecord(cardName, rec) {
  try {
    const all = llmLoadStatsRead();
    const cur = all[cardName] || { count: 0, history: [] };
    cur.count = (cur.count || 0) + 1;
    cur.last = rec;
    cur.history = [rec].concat(Array.isArray(cur.history) ? cur.history : []).slice(0, 20);
    const totals = cur.history.map(h => h.totalSec).filter(v => Number.isFinite(v));
    cur.avgTotalSec = totals.length ? Math.round(totals.reduce((a, b) => a + b, 0) / totals.length) : null;
    cur.minTotalSec = totals.length ? Math.min.apply(null, totals) : null;
    cur.maxTotalSec = totals.length ? Math.max.apply(null, totals) : null;
    all[cardName] = cur;
    fs.writeFileSync(LLM_LOAD_STATS_FILE, JSON.stringify(all, null, 2) + "\n");
    return cur;
  } catch (e) { console.error("[llm-load-stats] ERR", (e && e.message) || e); return null; }
}
function llmLoadStatsSummary(cardName) {
  const cur = llmLoadStatsRead()[cardName];
  if (!cur || !cur.last) return null;
  return { count: cur.count || 0, last: cur.last, avgTotalSec: cur.avgTotalSec, minTotalSec: cur.minTotalSec, maxTotalSec: cur.maxTotalSec };
}
async function llmStopOtherCards(keepCard) {
  let cards = {}; try { cards = rt.loadCards(); } catch {}
  const targets = Object.values(cards).filter(c => c && c.name !== keepCard && (c.runtime || "docker") === "docker");
  const stopped = [], errors = [];
  await Promise.all(targets.map(async c => {
    try {
      const st = await containerState(c.name);
      if (st === "running" || st === "restarting" || st === "paused") {
        const r = await rt.sh(rt.DOCKER_BIN, ["stop", "-t", "5", c.name], { timeout: 60000 });
        if (r.ok) stopped.push(c.name);
        else errors.push(c.name + ": " + String(r.stderr || "docker stop failed").slice(0, 160));
      }
    } catch (e) { errors.push(c.name + ": " + String((e && e.message) || e)); }
  }));
  stopped.sort(); errors.sort();
  return { stopped, errors };
}
async function llmWaitCardHealth(card, timeoutMs) {
  const base = "http://host.docker.internal:" + Number(card.port || 0);
  const end = Date.now() + (timeoutMs || 60000);
  while (Date.now() < end) {
    try { const r = await fetch(base + "/health", { signal: AbortSignal.timeout(2500) }); if (r.ok) return true; } catch {}
    await llmSleep(1000);
  }
  return false;
}
async function llmWaitModelLoaded(seq, engine, timeoutMs) {
  const end = Date.now() + (timeoutMs || 15 * 60 * 1000);
  while (Date.now() < end) {
    if (seq !== llmSwitchSeq) return false;
    if (engine === "llama") {
      const lp = await llamaProbe();
      if (lp && lp.status === "ready") return true;
    } else {
      try {
        const mr = await fetch("http://host.docker.internal:27845/metrics", { headers: { authorization: "Bearer " + (process.env.HARMONY_ENGINE_KEY || "CHANGE_ME") }, signal: AbortSignal.timeout(3000) });
        if (mr.ok) { const m = await mr.json(); const live = m.live || {}; if (live.state && live.state !== "unloaded") return true; }
      } catch {}
    }
    await llmSleep(1500);
  }
  return false;
}
async function llmStartModelEngine(seq, modelKey, cardName) {
  const d = HARMONY_LLM_MODELS[modelKey];
  if (!d) throw new Error("unknown model: " + modelKey);
  const engine = d.engine || "llama";
  const cs0 = await ensureEngineContainer(engine);
  if (!cs0) throw new Error("engine container create failed: " + engine);
  setActiveEngine(engine);
  const e = HARMONY_LLM_ENGINES[engine];
  for (let i = 0; i < 60; i++) {
    if (seq !== llmSwitchSeq) return;
    const cs = await containerState(e.container);
    if (cs === "running") break;
    if (cs === "exited" || cs === "created" || cs === "paused") {
      const r = await rt.sh(rt.DOCKER_BIN, ["start", e.container], { timeout: 60000 });
      if (!r.ok) throw new Error("engine start failed: " + engine + " " + String(r.stderr || "").slice(0, 200));
    }
    await llmSleep(1000);
    if (i === 59) throw new Error("engine container not running: " + e.container);
  }
  const startedAt = new Date().toISOString();
  if (engine === "strata") {
    let ready = false;
    // Qwen4 首次启动会下载引擎/准备模型数据，/health 要等权重加载完才 200；给足 20 分钟。
    for (let i = 0; i < 1200; i++) {
      if (seq !== llmSwitchSeq) return;
      try { const h = await fetch("http://host.docker.internal:27845/health", { headers: { authorization: "Bearer " + (process.env.HARMONY_ENGINE_KEY || "CHANGE_ME") }, signal: AbortSignal.timeout(2500) }); if (h.ok) { ready = true; break; } } catch {}
      await llmSleep(1000);
    }
    if (!ready) throw new Error("strata /health 未就绪（等待 20 分钟）");
    let already = false;
    try { const mr = await fetch("http://host.docker.internal:27845/metrics", { headers: { authorization: "Bearer " + (process.env.HARMONY_ENGINE_KEY || "CHANGE_ME") }, signal: AbortSignal.timeout(3000) }); if (mr.ok) { const m = await mr.json(); const ls = (m.live || {}).state; if (ls && ls !== "unloaded") already = true; } } catch {}
    if (!already) {
      try { await llmLocalFetch("/load", { method: "POST", headers: { "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(30000) }); } catch (e) { console.error("[llm-switch] strata /load ERR", (e && e.message) || e); }
    }
    writeLlmRunning({ engine: engine, model: llmModelKey, startedAt: startedAt });
    return;
  }
  let h = null;
  try { h = await fetch("http://host.docker.internal:27843/health", { headers: { authorization: "Bearer " + (process.env.HARMONY_ENGINE_KEY || "CHANGE_ME") }, signal: AbortSignal.timeout(2500) }); } catch {}
  let running = null; try { running = JSON.parse(fs.readFileSync(LLM_RUNNING_FILE, "utf8")); } catch {}
  if (running && running.engine === "llama" && running.model !== modelKey) {
    // 同引擎换模型（如 Q4_K_XL -> Q4_K_M）：必须先杀旧 llama-server，否则新进程绑不上端口、旧权重继续服务。
    await rt.sh(rt.DOCKER_BIN, ["exec", HARMONY_LLM_ENGINES.llama.container, "sh", "-c", "pkill -TERM -x llama-server || true"], { timeout: 20000 });
    for (let i = 0; i < 20; i++) { await llmSleep(1000); try { const hh = await fetch("http://host.docker.internal:27843/health", { signal: AbortSignal.timeout(1500) }); if (!hh) break; } catch { break; } }
    h = null;
  }
  if (!h) {
    let execOk = false, lastErr = "";
    for (let i = 0; i < 15; i++) {
      if (seq !== llmSwitchSeq) return;
      const r = await rt.sh(rt.DOCKER_BIN, ["exec", "-d", HARMONY_LLM_ENGINES.llama.container, "sh", "-c", llamaServerCmdFor(d) + " > /var/log/llama-server.log 2>&1"], { timeout: 15000 });
      if (r.ok) { execOk = true; break; }
      lastErr = String(r.stderr || "").slice(0, 200);
      await llmSleep(1000);
    }
    if (!execOk) throw new Error("llama-server start failed: " + lastErr);
  }
  writeLlmRunning({ engine: engine, model: llmModelKey, startedAt: startedAt });
}
async function llmSwitchToCard(cardName) {
  const cards = rt.loadCards();
  const card = cards[cardName];
  if (!card) throw new Error("unknown card: " + cardName);
  const mapped = llmCardModel(cardName);
  const target = "card:" + cardName;
  const seq = ++llmSwitchSeq;
  llmClearIntentionalUnload();
  setActiveTarget(target);
  if (mapped) { selectLlmModel(mapped); setActiveEngine(HARMONY_LLM_MODELS[mapped].engine || "llama"); }
  llmIdleState.lastActivity = Date.now();
  llmSetSwitchState({ target, card: cardName, seq, model: mapped || null, phase: "stopping", error: null, stopped: [], stopErrors: [], startedAt: new Date().toISOString() });
  const timing = { dockerStartAt: null, healthAt: null, loadStartAt: null, readyAt: null, alreadyRunning: false };
  (async function () {
    try {
      const engine = mapped ? (HARMONY_LLM_MODELS[mapped].engine || "llama") : null;
      try { await llmUnloadOtherWeights(engine, cardName); } catch (e) { console.error("[llm-switch] unload ERR", (e && e.message) || e); }
      if (seq !== llmSwitchSeq) return;
      llmSetSwitchState(Object.assign({}, llmSwitchState, { phase: "stopping" }));
      const sr = await llmStopOtherCards(cardName);
      if (seq !== llmSwitchSeq) return;
      llmSetSwitchState(Object.assign({}, llmSwitchState, { phase: "starting", stopped: sr.stopped, stopErrors: sr.errors }));
      if ((card.runtime || "docker") === "docker") {
        timing.dockerStartAt = new Date().toISOString();
        let cs = await containerState(cardName);
        if (cs === "running") timing.alreadyRunning = true;
        if (cs !== "running") {
          const r = await rt.sh(rt.DOCKER_BIN, ["start", cardName], { timeout: 60000 });
          if (!r.ok) throw new Error("docker start " + cardName + " 失败: " + String(r.stderr || "").slice(0, 200));
        }
        for (let i = 0; i < 60; i++) {
          cs = await containerState(cardName);
          if (cs === "running") break;
          await llmSleep(1000);
        }
        if (cs !== "running") throw new Error("容器未进入 running: " + (cs || "unknown"));
        const hok = await llmWaitCardHealth(card, 120000);
        if (!hok) throw new Error("容器启动后 /health 未就绪: " + cardName);
        timing.healthAt = new Date().toISOString();
      }
      if (seq !== llmSwitchSeq) return;
      if (mapped) {
        timing.loadStartAt = new Date().toISOString();
        llmSetSwitchState(Object.assign({}, llmSwitchState, { phase: "loading" }));
        await llmStartModelEngine(seq, mapped, cardName);
        if (seq !== llmSwitchSeq) return;
        const loaded = await llmWaitModelLoaded(seq, HARMONY_LLM_MODELS[mapped].engine || "llama", 15 * 60 * 1000);
        if (seq !== llmSwitchSeq) return;
        if (!loaded) throw new Error("权重加载超时: " + mapped);
      } else if (cardName !== "20081-oes" && cardName !== "20082-helloworld-flask") {
        try { await llmCardWeightAction(card, "load"); } catch (e) {}
      }
      if (seq !== llmSwitchSeq) return;
      timing.readyAt = new Date().toISOString();
      const _t0 = Date.parse(timing.dockerStartAt || timing.loadStartAt || timing.readyAt);
      const _th = timing.healthAt ? Date.parse(timing.healthAt) : null;
      const _tl = timing.loadStartAt ? Date.parse(timing.loadStartAt) : null;
      const _tr = Date.parse(timing.readyAt);
      const loadStats = llmLoadStatsRecord(cardName, {
        at: timing.readyAt, model: mapped || null, alreadyRunning: timing.alreadyRunning,
        dockerStartAt: timing.dockerStartAt, healthAt: timing.healthAt, loadStartAt: timing.loadStartAt, readyAt: timing.readyAt,
        startToHealthSec: _th != null ? Math.round((_th - _t0) / 1000) : null,
        loadSec: _tl != null ? Math.round((_tr - _tl) / 1000) : null,
        totalSec: Math.round((_tr - _t0) / 1000)
      });
      llmSetSwitchState(Object.assign({}, llmSwitchState, { phase: "ready", readyAt: timing.readyAt, error: null, timing, loadStats }));
      console.log("[llm-switch] ready:", target, "model=" + (mapped || "-"), "stopped=" + (llmSwitchState && llmSwitchState.stopped ? llmSwitchState.stopped.join(",") : ""));
    } catch (e) {
      if (seq !== llmSwitchSeq) return;
      llmSetSwitchState(Object.assign({}, llmSwitchState, { phase: "error", error: String((e && e.message) || e).slice(0, 500) }));
      console.error("[llm-switch] " + cardName + " failed:", (e && e.stack) || e);
    }
  })();
  return llmSwitchState;
}


// ---------- LLM 仪表盘接活保活（Jim 2026-12-30 决定 C） ----------
// 保安 ensure-cards 不再拉任何 docker 卡（排他说了算）；仪表盘/hub 只保活当前 active 卡：
// active 卡容器退了就 docker start，引擎挂了就按 llmStartModelEngine 重拉模型；非 active 卡绝不碰。
// 主动卸载（空闲 TTL / 手动 unload）打标记，保活不把主动卸载的权重拉回来。
const LLM_KEEPALIVE_FILE = path.join(rt.STATE_DIR, "llm-keepalive.json");
const LLM_INTENTIONAL_UNLOAD_FILE = path.join(rt.STATE_DIR, "llm-intentional-unload.json");
function llmMarkIntentionalUnload(modelKey, reason) {
  try { fs.writeFileSync(LLM_INTENTIONAL_UNLOAD_FILE, JSON.stringify({ model: modelKey || llmModelKey, reason: reason || "", at: new Date().toISOString() }, null, 2) + "\n"); } catch {}
}
function llmClearIntentionalUnload() { try { fs.unlinkSync(LLM_INTENTIONAL_UNLOAD_FILE); } catch {} }
function llmIntentionalUnload(modelKey) {
  try { const j = JSON.parse(fs.readFileSync(LLM_INTENTIONAL_UNLOAD_FILE, "utf8")); return j && j.model === modelKey ? j : null; } catch { return null; }
}
const llmKeepalive = { busy: false, intervalSec: 30, lastCheckAt: null, lastResult: null, failures: 0, nextAllowedAt: 0, records: [] };
try { const _kj = JSON.parse(fs.readFileSync(LLM_KEEPALIVE_FILE, "utf8")); if (Array.isArray(_kj.records)) llmKeepalive.records = _kj.records.slice(0, 20); } catch {}
function llmKeepaliveRecord(rec) {
  llmKeepalive.records = [rec].concat(llmKeepalive.records).slice(0, 20);
  try { fs.writeFileSync(LLM_KEEPALIVE_FILE, JSON.stringify({ records: llmKeepalive.records }, null, 2) + "\n"); } catch {}
  console.log("[llm-keepalive]", rec.at, rec.card || rec.target || "-", rec.action, rec.ok ? "ok" : "FAIL", rec.detail || "");
}
function llmKeepaliveSummary() {
  return { intervalSec: llmKeepalive.intervalSec, active: readActiveTarget() || null, lastCheckAt: llmKeepalive.lastCheckAt, lastResult: llmKeepalive.lastResult, failures: llmKeepalive.failures, records: llmKeepalive.records.slice(0, 5) };
}
async function llmKeepaliveTick() {
  if (llmKeepalive.busy) return;
  if (Date.now() < llmKeepalive.nextAllowedAt) return;
  const phase = llmSwitchState && llmSwitchState.phase;
  if (phase === "stopping" || phase === "starting" || phase === "loading") return; // 切换进行中不触发，避免和 llmSwitchToCard 打架
  const target = readActiveTarget();
  if (!target) return;
  llmKeepalive.busy = true;
  llmKeepalive.lastCheckAt = new Date().toISOString();
  const seqAtStart = llmSwitchSeq;
  try {
    let cardName = null, modelKey = null;
    if (target.startsWith("card:")) { cardName = target.slice(5); modelKey = llmCardModel(cardName); }
    else if (target.startsWith("model:")) { modelKey = target.slice(6); }
    const actions = [];
    if (cardName) {
      let cards = {}; try { cards = rt.loadCards(); } catch {}
      const card = cards[cardName];
      if (card && (card.runtime || "docker") === "docker") {
        const cs = await containerState(cardName);
        if (seqAtStart !== llmSwitchSeq || readActiveTarget() !== target) { llmKeepalive.lastResult = "superseded"; return; }
        if (cs !== "running") {
          const verb = cs === "paused" ? "unpause" : "start";
          const r = await rt.sh(rt.DOCKER_BIN, [verb, cardName], { timeout: 60000 });
          if (!r.ok) throw new Error("docker " + verb + " " + cardName + " 失败: " + String(r.stderr || "").slice(0, 200));
          let cs2 = null;
          for (let i = 0; i < 60; i++) { cs2 = await containerState(cardName); if (cs2 === "running") break; await llmSleep(1000); }
          if (cs2 !== "running") throw new Error("保活拉起后容器未 running: " + cardName + " (" + (cs2 || "unknown") + ")");
          const hok = await llmWaitCardHealth(card, 90000);
          if (!hok) throw new Error("保活拉起后 /health 未就绪: " + cardName);
          actions.push("docker-" + verb + " (was " + (cs || "unknown") + ")");
        }
      }
    }
    if (modelKey && HARMONY_LLM_MODELS[modelKey]) {
      const engine = HARMONY_LLM_MODELS[modelKey].engine || "llama";
      const intentional = llmIntentionalUnload(modelKey);
      if (intentional) {
        llmKeepalive.lastResult = actions.length ? "recovered" : "intentional-unload";
      } else {
        let engineOk = false, engineLoading = false;
        if (engine === "llama") {
          const lp = await llamaProbe();
          engineOk = !!(lp && lp.status === "ready");
          engineLoading = !!(lp && lp.status === "loading");
        } else {
          try {
            const mr = await fetch("http://host.docker.internal:27845/metrics", { headers: { authorization: "Bearer " + (process.env.HARMONY_ENGINE_KEY || "CHANGE_ME") }, signal: AbortSignal.timeout(3000) });
            if (mr.ok) { const m = await mr.json(); const st = (m.live || {}).state; engineOk = !!st && st !== "unloaded"; }
          } catch {}
        }
        if (!engineOk && !engineLoading) {
          if (seqAtStart !== llmSwitchSeq || readActiveTarget() !== target) { llmKeepalive.lastResult = "superseded"; return; }
          await llmStartModelEngine(seqAtStart, modelKey, cardName);
          const loaded = await llmWaitModelLoaded(seqAtStart, engine, 15 * 60 * 1000);
          if (seqAtStart !== llmSwitchSeq) { llmKeepalive.lastResult = "superseded"; return; }
          if (!loaded) throw new Error("保活重拉模型超时: " + modelKey);
          actions.push("engine-reload " + engine + "/" + modelKey);
        }
      }
    }
    if (actions.length) {
      llmKeepalive.failures = 0;
      llmKeepalive.lastResult = "recovered";
      llmKeepaliveRecord({ at: new Date().toISOString(), target, card: cardName, model: modelKey, action: actions.join("; "), ok: true, detail: "active 卡已自动拉回" });
    } else if (!llmKeepalive.lastResult || llmKeepalive.lastResult === "recovered") {
      llmKeepalive.lastResult = "ok";
    }
    if (llmKeepalive.lastResult === "ok") llmKeepalive.failures = 0;
  } catch (e) {
    llmKeepalive.failures += 1;
    const backoffSec = Math.min(600, 30 * Math.pow(2, llmKeepalive.failures));
    llmKeepalive.nextAllowedAt = Date.now() + backoffSec * 1000;
    llmKeepalive.lastResult = "error";
    llmKeepaliveRecord({ at: new Date().toISOString(), target, card: target.startsWith("card:") ? target.slice(5) : null, action: "keepalive", ok: false, detail: String((e && e.message) || e).slice(0, 300) + " (退避 " + backoffSec + "s)" });
  } finally {
    llmKeepalive.busy = false;
  }
}
setTimeout(() => { llmKeepaliveTick().catch((e) => console.error("[llm-keepalive] ERR", e)); setInterval(() => { llmKeepaliveTick().catch((e) => console.error("[llm-keepalive] ERR", e)); }, llmKeepalive.intervalSec * 1000); }, 45000);

applyHarmonyModel();
const LLM_MARKET = [
  { id: "meta-models/Muse-Glimmer-30B", name: "Muse-Glimmer-30B", provider: "meta-models", size: "22.7 GB", desc: "Meta 30B 多模态 agentic 模型 · GGUF KQuant-Dynamic Q4_K_XL + mmproj + dflash", dir: "models/meta-models/Muse-Glimmer-30B", downloaded: true },
  { id: "unsloth/Qwen3.6-27B", name: "Qwen3.6-27B", provider: "unsloth", size: "18.5 GB", desc: "Qwen3.6-27B GGUF · UD-Q4_K_XL + mmproj-F16", dir: "models/unsloth/Qwen3.6-27B", files: [ { name: "Qwen3.6-27B-UD-Q4_K_XL.gguf", url: "https://huggingface.co/unsloth/Qwen3.6-27B-GGUF/resolve/main/Qwen3.6-27B-UD-Q4_K_XL.gguf" }, { name: "mmproj-F16.gguf", url: "https://huggingface.co/unsloth/Qwen3.6-27B-GGUF/resolve/main/mmproj-F16.gguf" } ] },
  { id: "unsloth/gemma-4-31B-it", name: "Gemma-4-31B-it", provider: "unsloth", size: "~18 GB", desc: "Gemma-4-31B-it GGUF（Q4 量化）", dir: "models/unsloth/gemma-4-31B-it", files: [ { name: "gemma-4-31B-it-Q4_K_M.gguf", url: "https://huggingface.co/unsloth/gemma-4-31B-it-GGUF/resolve/main/gemma-4-31B-it-Q4_K_M.gguf" } ] },
  { id: "meta-models/Muse-Glimmer-1.5-30B", name: "Muse-Glimmer-1.5-30B", provider: "meta-models", size: "19.3 GB", desc: "Muse-Glimmer-1.5-30B INT4 GGUF + mmproj + dflash", dir: "models/meta-models/Muse-Glimmer-1.5-30B", files: [ { name: "Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf", url: "https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-GGUF/resolve/main/Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf" } ] }
];
// ---------- harmony LLM dashboard + idle unload (2026-12-21) ----------
const HARMONY_LLM_LOCAL = process.env.HARMONY_LLM_LOCAL_BASE || "http://host.docker.internal:27845";
const HARMONY_LLM_LOCAL_KEY = process.env.HARMONY_LLM_LOCAL_KEY || (process.env.HARMONY_ENGINE_KEY || "CHANGE_ME");
const LLM_TTL_FILE = path.join(rt.STATE_DIR, "llm-ttl.json");
const llmIdleState = { ttlSec: 3600, lastActivity: Date.now(), lastReqCount: null };
try { const _j = JSON.parse(fs.readFileSync(LLM_TTL_FILE, "utf8")); if (Number.isFinite(Number(_j.ttlSec))) llmIdleState.ttlSec = Math.max(0, Number(_j.ttlSec)); } catch {}
function saveLlmTtl() { try { fs.writeFileSync(LLM_TTL_FILE, JSON.stringify({ ttlSec: llmIdleState.ttlSec, updatedAt: new Date().toISOString() }, null, 2) + "\n"); } catch {} }
async function llmLocalFetch(pathname, opts) {
  const o = Object.assign({}, opts || {});
  o.headers = Object.assign({ authorization: "Bearer " + HARMONY_LLM_LOCAL_KEY }, o.headers || {});
  return await fetch(HARMONY_LLM_LOCAL + pathname, o);
}
function hostMemoryInfo() {
  try { const os = require("os"); const total = os.totalmem(); const free = os.freemem(); return { ram_used: Math.max(0, total - free), ram_total: total }; }
  catch { return { ram_used: null, ram_total: null }; }
}
function promValue(text, name) {
  for (const line of String(text || "").split(/\r?\n/)) {
    if (!line.startsWith(name)) continue;
    const rest = line.slice(name.length);
    if (rest && !/^[{ ]/.test(rest)) continue;
    const m = rest.match(/([-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?)\s*$/);
    if (m) return Number(m[1]);
  }
  return null;
}
async function llamaMetricsInfo() {
  try {
    const r = await fetch("http://host.docker.internal:27843/metrics", { headers: { authorization: "Bearer " + (process.env.HARMONY_ENGINE_KEY || "CHANGE_ME") }, signal: AbortSignal.timeout(2500) });
    if (!r.ok) return null;
    const text = await r.text();
    const gauge = promValue(text, "llamacpp:predicted_tokens_seconds");
    const tokens = promValue(text, "llamacpp:tokens_predicted_total");
    const seconds = promValue(text, "llamacpp:tokens_predicted_seconds_total");
    const avg = (tokens != null && seconds != null && seconds > 0) ? (tokens / seconds) : (gauge || 0);
    const pt = promValue(text, "llamacpp:prompt_tokens_total");
    const ps = promValue(text, "llamacpp:prompt_seconds_total");
    const pGauge = promValue(text, "llamacpp:prompt_tokens_seconds") || 0;
    const pAvg = (pt != null && ps != null && ps > 0) ? (pt / ps) : pGauge;
    if (tokens == null && gauge == null) return null;
    return { tok_s: avg, tok_s_mean: avg, prefill_tok_s_mean: pAvg }; 
  } catch { return null; }
}
async function llmIdleTick() {
  if (!llmIdleState.ttlSec) return;
  const now = Date.now();
  const d = harmonyModel();
  if (d.backend === "strata") {
    let m;
    try { const r = await llmLocalFetch("/metrics"); if (!r.ok) return; m = await r.json(); } catch { return; }
    const live = m.live || {};
    const total = Number((m.totals && m.totals.requests) || 0);
    const busy = ["generating", "reading"].includes(live.state) || Number(live.queued || 0) > 0 || Number(live.running || 0) > 0;
    if (llmIdleState.lastReqCount === null) llmIdleState.lastReqCount = total;
    if (total !== llmIdleState.lastReqCount || busy) { llmIdleState.lastActivity = now; llmIdleState.lastReqCount = total; }
    if (live.state === "idle" && now - llmIdleState.lastActivity > llmIdleState.ttlSec * 1000) {
      llmMarkIntentionalUnload(llmModelKey, "idle-ttl");
      try { await llmLocalFetch("/unload", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }); console.log("[harmony] llm idle unload (" + llmIdleState.ttlSec + "s)"); } catch {}
      llmIdleState.lastActivity = Date.now();
    }
    return;
  }
  const lp = await llamaProbe();
  if (!lp) return;
  if (lp.status === "loading" || lp.busy) { llmIdleState.lastActivity = now; return; }
  if (lp.idTask != null && lp.idTask !== llmIdleState.lastLlamaTask) { llmIdleState.lastLlamaTask = lp.idTask; llmIdleState.lastActivity = now; }
  if (now - llmIdleState.lastActivity > llmIdleState.ttlSec * 1000) {
    llmMarkIntentionalUnload(llmModelKey, "idle-ttl");
    try { await rt.sh(rt.DOCKER_BIN, ["exec", HARMONY_LLM_CONTAINER, "sh", "-c", "pkill -TERM -x llama-server || true"], { timeout: 20000 }); console.log("[harmony] llm idle unload llama weights (" + llmIdleState.ttlSec + "s)"); } catch {}
    try { await llmDropPagecache(d); } catch {}
    llmIdleState.lastActivity = Date.now();
  }
}
async function llmGpuFallback() {
  for (const c of ["harmony-llama", "harmony-strata"]) {
    try {
      const r = await rt.sh(rt.DOCKER_BIN, ["exec", c, "nvidia-smi", "--query-gpu=temperature.gpu,memory.used,memory.total,utilization.gpu,power.draw", "--format=csv,noheader,nounits"], { timeout: 8000 });
      if (!r.ok) continue;
      const first = String(r.stdout || "").trim().split(/\r?\n/)[0] || "";
      const p = first.split(/[\s,]+/).map(Number);
      if (p.length < 4 || p.slice(0, 4).some(x => !Number.isFinite(x))) continue;
      return { gpu_temp: p[0], gpu_power: Number.isFinite(p[4]) ? p[4] : null, gpu_mem_used: p[1] * 1048576, gpu_mem_total: p[2] * 1048576, gpu_util: p[3] };
    } catch {}
  }
  return {};
}
const llamaRateState = { at: 0, total: 0, tok_s: 0 };
async function llamaProbe() {
  try {
    const h = await fetch("http://host.docker.internal:27843/health", { headers: { authorization: "Bearer " + (process.env.HARMONY_ENGINE_KEY || "CHANGE_ME") }, signal: AbortSignal.timeout(2500) });
    if (h.status === 503) return { status: "loading", busy: false, idTask: null, phase: "loading", prefill: null, tok_s: 0 };
    if (!h.ok) return null;
    let busy = false, idTask = null, phase = null, prefill = null, totalDecoded = 0;
    try {
      const sr = await fetch("http://host.docker.internal:27843/slots", { headers: { authorization: "Bearer " + (process.env.HARMONY_ENGINE_KEY || "CHANGE_ME") }, signal: AbortSignal.timeout(2500) });
      if (sr.ok) { const a = await sr.json(); const slots = Array.isArray(a) ? a : [];
        for (const sl of slots) { if (sl && sl.is_processing) { busy = true; idTask = sl.id_task;
          const tot = Number(sl.n_prompt_tokens || 0), done = Number(sl.n_prompt_tokens_processed || 0);
          prefill = tot > 0 ? { total: tot, done: done, pct: Math.min(100, Math.round(done * 100 / tot)) } : null;
          phase = (prefill && prefill.done < prefill.total) ? "prefill" : "generating";
          const nt = sl.next_token && typeof sl.next_token === "object" ? sl.next_token.n_decoded : null;
          const dv = Number(nt != null ? nt : (sl.n_decoded != null ? sl.n_decoded : sl.tokens_predicted));
          if (Number.isFinite(dv) && dv > 0) totalDecoded += dv;
        } } }
    } catch {}
    let tok_s = 0;
    if (busy && totalDecoded > 0) {
      const now = Date.now();
      if (llamaRateState.at && now > llamaRateState.at && totalDecoded >= llamaRateState.total) {
        const dt = (now - llamaRateState.at) / 1000;
        const delta = totalDecoded - llamaRateState.total;
        if (dt >= 0.2 && delta > 0) llamaRateState.tok_s = delta / dt;
      }
      llamaRateState.at = now; llamaRateState.total = totalDecoded; tok_s = llamaRateState.tok_s || 0;
    } else if (!busy) { llamaRateState.at = 0; llamaRateState.total = 0; tok_s = llamaRateState.tok_s || 0; }
    return { status: "ready", busy, idTask, phase, prefill, tok_s };
  } catch { return null; }
}
async function containerState(name) {
  try { const r = await rt.sh(rt.DOCKER_BIN, ["inspect", "-f", "{{.State.Status}}", name], { timeout: 6000 }); if (!r.ok) return null; return String(r.stdout || "").trim(); } catch { return null; }
}
async function ensureEngineContainer(engine) {
  const e = HARMONY_LLM_ENGINES[engine];
  if (!e) return null;
  const cs = await containerState(e.container);
  if (cs) return cs;
  const args = engine === "llama"
    ? ["create","--name",e.container,"--restart","unless-stopped","--gpus","all","--shm-size","2g","-p","127.0.0.1:27843:8080","-v","C:/Users/qq939/Downloads/harmony/models:/models:ro","--entrypoint","sleep","ghcr.io/ggml-org/llama.cpp:server-cuda","infinity"]
    : ["create","--name",e.container,"--restart","no","--gpus","all","--ulimit","memlock=-1:-1","--shm-size","2g","--stop-timeout","120","-p","127.0.0.1:27845:8080","-v","C:/Users/qq939/Downloads/harmony/models:/models","-v","harmony-llm-data:/data","-e","MODEL_PATH=/models/models/qwen4-35b-a3b","-e","API_KEY=agent","-e","STRATA_EMBED_VRAM=1","-e","FAMILY=qwen","harmony-strata:0.2.35-cuda13","run"];
  const r = await rt.sh(rt.DOCKER_BIN, args, { timeout: 60000 });
  if (!r.ok) return null;
  return "created";
}async function llmDownPayload(errMsg) {
  const g = await llmGpuFallback();
  const lp = await llamaProbe();
  const hm = hostMemoryInfo();
  const modelName = "harmony-llm/" + llmModelKey;
  const base = { ok: true, loaded: true, model: modelName, gpu_temp: null, gpu_util: null, gpu_power: null, gpu_mem_used: null, gpu_mem_total: null, ram_used: hm.ram_used, ram_total: hm.ram_total, tok_s: 0, tok_s_mean: 0, prefill_tok_s_mean: 0, last: null, vram_free_mib: null, totals: null, gpu_name: null, ttlSec: llmIdleState.ttlSec, idleSec: Math.round((Date.now() - llmIdleState.lastActivity) / 1000), llama: true, phase: null, prefillPct: null, prefillDone: null, prefillTotal: null, engine: activeEngine(), error: errMsg || null };
  if (lp && lp.status === "ready") {
    const st = lp.busy ? (lp.phase || "generating") : "idle";
    const run = readLlmRunning() || {};
    let readyAt = run.readyAt || null;
    if (!readyAt) { readyAt = new Date().toISOString(); writeLlmRunning({ model: run.model || llmModelKey, startedAt: run.startedAt || readyAt, readyAt: readyAt }); }
    const startedMs = Date.parse(run.startedAt || readyAt || new Date().toISOString());
    const readyMs = Date.parse(readyAt);
    return Object.assign(base, { state: st, loaded: true, phase: lp.phase, prefillPct: lp.prefill ? lp.prefill.pct : null, prefillDone: lp.prefill ? lp.prefill.done : null, prefillTotal: lp.prefill ? lp.prefill.total : null, tok_s: lp.tok_s || 0, tok_s_mean: lp.tok_s || 0, loadStartedAt: run.startedAt || null, loadDurationSec: Math.round((readyMs - startedMs) / 1000), loadedSec: Math.round((Date.now() - readyMs) / 1000), loading: false }, g);
  }
  if (lp && lp.status === "loading") { const run = readLlmRunning() || {}; const stMs = Date.parse(run.startedAt || new Date().toISOString()); return Object.assign(base, { state: "loading", loaded: false, phase: "loading", loading: true, loadStartedAt: run.startedAt || null, loadElapsedSec: Math.round((Date.now() - stMs) / 1000) }, g); }
  const cs = await containerState(HARMONY_LLM_ENGINES[activeEngine()].container);
  const st2 = cs === "running" ? "unloaded" : "down";
  return Object.assign(base, { state: st2, loaded: false, model: "", llama: st2 === "down", phase: st2 === "unloaded" ? "unloaded" : null, error: st2 === "unloaded" ? null : errMsg }, g);
}

setInterval(() => { llmIdleTick().catch((e) => console.error("[llm-idle-tick] ERR", e)); }, 30000);
const { Readable } = require("stream");
const llmDownloads = new Map();
function currentLlmProfile() {
  try { const s = JSON.parse(fs.readFileSync(LLM_STATE, "utf8")); if (LLM_PROFILES[s.profile]) return s.profile; } catch {}
  return process.env.HARMONY_LLM_PROFILE && LLM_PROFILES[process.env.HARMONY_LLM_PROFILE] ? process.env.HARMONY_LLM_PROFILE : "harmony-llm";
}
function setLlmProfile(name) {
  if (!LLM_PROFILES[name]) return false;
  rt.ensureDirs();
  fs.writeFileSync(LLM_STATE, JSON.stringify({ profile: name, updatedAt: new Date().toISOString() }, null, 2) + "\n");
  return true;
}
async function llmChat(profileName, messages, maxTokens = 1024, system) {
  const name = LLM_PROFILES[profileName] ? profileName : currentLlmProfile();
  const p = LLM_PROFILES[name];
  const body = { model: p.model, max_tokens: maxTokens, messages };
  // Local Qwen (Strata) honors Anthropic-style thinking:{type:"disabled"} and then returns text only.
  // chat_template_kwargs.enable_thinking=false alone was verified NOT to work on that server (still thinking).
  if (name === "harmony-llm") { body.thinking = { type: "disabled" }; body.chat_template_kwargs = { enable_thinking: false }; }
  if (system) body.system = system;
  try {
    const _llmBase = p.base_url.replace(/\/$/, "");
    // base_url ending in /v1 => OpenAI-compatible gateway (e.g. ccswitch.dimond.top -> Strata):
    // POST /v1/chat/completions with Bearer auth; otherwise keep Anthropic-style /v1/messages (2026-12-20).
    const _openai = _llmBase.endsWith("/v1");
    const _llmUrl = _openai ? _llmBase + "/chat/completions" : _llmBase + "/v1/messages";
    const _headers = _openai
      ? { "content-type": "application/json", authorization: "Bearer " + (p.api_key || "dummy") }
      : { "content-type": "application/json", "x-api-key": p.api_key || "dummy", "anthropic-version": "2023-06-01" };
    const resp = await fetch(_llmUrl, {
      method: "POST",
      headers: _headers,
      body: JSON.stringify(body), signal: AbortSignal.timeout(600000),
    });
    const raw = await resp.text();
    let data; try { data = JSON.parse(raw); } catch { data = { raw }; }
    let text = "";
    if (Array.isArray(data.content)) text = data.content.filter(c => c.type === "text").map(c => c.text).join("");
    else if (data.choices && data.choices[0] && data.choices[0].message) text = String(data.choices[0].message.content || "");
    return { profile: name, model: p.model, status: resp.status, ok: resp.status === 200, text, raw: data };
  } catch (e) {
    const _why = String((e && e.cause && (e.cause.code || e.cause.message)) || (e && e.message) || e); const _stopped = await containerState(harmonyModel().container); const _hint = (_stopped === "exited" || _stopped === "created") ? "（harmony LLM 权重已卸载：请在 LLM 仪表盘点「加载权重」）" : "";
    return { profile: name, model: p.model, status: 502, ok: false, text: "", raw: { error: _why + _hint }, error: _why + _hint };
  }
}

// ---------- small helpers ----------
function send(res, status, body, type = "application/json; charset=utf-8", extraHeaders) {
  if (res.headersSent) return;
  const data = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  const headers = { "content-type": type, "content-length": data.length, "cache-control": "no-store", ...(extraHeaders || {}) };
  res.writeHead(status, headers);
  res.end(data);
}
function htmlEsc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function readBody(req, limit = 12 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let total = 0;
    req.on("data", c => { total += c.length; if (total > limit) { reject(new Error("body too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
async function readJsonBody(req) {
  const raw = (await readBody(req)).toString("utf8");
  if (!raw.trim()) return {};
  try { const v = JSON.parse(raw); return v && typeof v === "object" ? v : {}; }
  catch { const e = new Error("invalid JSON body"); e.status = 400; throw e; }
}
function toBool(v) {
  if (v === true || v === false) return v;
  if (v === 1 || v === 0) return !!v;
  if (typeof v === "string") { const s = v.trim().toLowerCase(); if (["true", "1", "yes", "on"].includes(s)) return true; if (["false", "0", "no", "off"].includes(s)) return false; }
  return undefined;
}
function readHubToken(req) {
  const h = req.headers["x-harmony-hub-token"]; if (h) return String(h).trim();
  const a = req.headers["authorization"]; if (a && /^Bearer\s+/i.test(String(a))) return String(a).replace(/^Bearer\s+/i, "").trim();
  return "";
}
function readControlToken(req, url) {
  try { const q = url.searchParams.get("token"); if (q) return q; } catch {}
  const h = req.headers["x-control-token"]; if (h) return String(h).trim();
  const a = req.headers["authorization"]; if (a && /^Bearer\s+/i.test(String(a))) return String(a).replace(/^Bearer\s+/i, "").trim();
  const c = String(req.headers.cookie || "");
  const m = c.match(/(?:^|;\s*)ctl_token=([^;]+)/);
  if (m) { try { return decodeURIComponent(m[1]); } catch { return m[1]; } }
  return "";
}
function authCookieHeader() { return "ctl_token=" + encodeURIComponent(CONTROL_TOKEN) + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000"; }
const authFailAt = new Map();
function authFailureLimited(req) {
  const ip = String((req.socket && req.socket.remoteAddress) || "unknown").replace(/^::ffff:/, "");
  const now = Date.now();
  const last = authFailAt.get(ip);
  if (last != null && now - last < 1000) return true;
  authFailAt.set(ip, now);
  if (authFailAt.size > 4096) { for (const [k, v] of authFailAt) if (now - v > 60000) authFailAt.delete(k); }
  return false;
}
function clampInt(v, def, min, max) { const n = parseInt(String(v == null ? "" : v), 10); if (!Number.isFinite(n)) return def; return Math.max(min, Math.min(max, n)); }

function parseHostHeader(value) {
  const raw = String(value || "").trim();
  const m = raw.match(/^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/);
  if (!m) return { hostname: raw.toLowerCase(), port: "" };
  return { hostname: m[1].toLowerCase(), port: m[2] || "" };
}
function findDomain(hostname) { for (const d of DOMAINS) { if (hostname === d || hostname.endsWith("." + d)) return d; } return null; }
function requestOrigin(req) {
  const firstHeader = v => String(v || "").split(",")[0].trim();
  const candidates = [req.headers.host, req.headers["x-forwarded-host"]].map(firstHeader).filter(Boolean);
  let parsed = null; let domain = null;
  for (const c of candidates) { const p = parseHostHeader(c); const d = findDomain(p.hostname); if (d) { parsed = p; domain = d; break; } }
  if (!parsed) {
    const fallbackPort = EDGE_PORT === 443 ? "" : ":" + EDGE_PORT;
    return { proto: "https", domain: DOMAIN, port: "", portSuffix: fallbackPort, origin: "https://" + DOMAIN + fallbackPort };
  }
  const { port } = parsed;
  const edgeProto = firstHeader(req.headers["x-harmony-edge-proto"]).toLowerCase();
  const fwdProto = firstHeader(req.headers["x-forwarded-proto"]).toLowerCase();
  let proto;
  if (TLS_DOMAINS.has(domain)) proto = "https";
  else if (fwdProto === "http" || fwdProto === "https") proto = fwdProto;
  else proto = edgeProto === "http" ? "http" : "https";
  const isDefaultPort = (proto === "https" && port === "443") || (proto === "http" && port === "80");
  const portSuffix = port && !isDefaultPort ? ":" + port : "";
  return { proto, domain, port, portSuffix, origin: proto + "://" + domain + portSuffix };
}
function cardUrl(origin, name) { return origin.proto + "://" + name + "." + origin.domain + origin.portSuffix + "/"; }

// ---------- agent item (harness-compatible + harmony fields) ----------
async function buildAgentItem(card, tail, origin) {
  const st = await rt.cardStatus(card);
  const logs = await rt.getLogs(card, tail);
  const registered = rt.isRegistered(card.name);
  const effProfile = card.llmProfileExplicit ? card.llmProfile : currentLlmProfile();
  return {
    container_name: card.name,
    name: card.name,
    agent_type: card.type,
    type: card.type,
    runtime: card.runtime,
    image: card.image,
    command: card.command,
    discovered: card.discovered === true,
    discovery: card.discovery || null,
    llmHub: card.llmHub,
    llmProfile: card.llmHub ? card.llmProfile : null,
    llmProfileEffective: card.llmHub ? effProfile : null,
    status: st.status,
    health: st.health,
    host_port: card.port,
    port: card.port,
    ssh_port: null,
    service_port: rt.SERVICE_PORT,
    managed: true,
    logs,
    state: card.state || "idle",
    registered,
    ports: card.extraPorts || [],
    cpu_cores: card.cpu_cores,
    thinkingLevel: card.thinkingLevel || rt.currentThinking(),
    workspace: card.workspace,
    url: cardUrl(origin, card.name),
    createdAt: card.createdAt,
    agent_state: {},
    daily_limit: 10,
    over_limit: false,
    params_version: 1,
    stuck: false,
    timed_out: false,
    today_cost: 0,
    today_usage: { cached: 0, cost: 0, day: new Date().toISOString().slice(0, 10), files: 0, fresh: 0, out: 0, turns: 0, updated_at: Date.now() / 1000 },
  };
}

// ---------- card operations ----------
// Harness rule: new cards take host ports from 19081 upward (skipping used/occupied ports).
async function pickPort(cards, preferredPort) {
  const used = new Set(Object.values(cards).map(c => Number(c.port)).filter(Boolean));
  for (const p of rt.DISCOVERY_SKIP_PORTS) used.add(p);
  const usable = async (p) => {
    if (!Number.isInteger(p) || p < rt.HARNESS_PORT_START || p > rt.HARNESS_PORT_END) return false;
    if (used.has(p)) return false;
    if (await rt.tcpOpen(p, 150)) return false;
    return true;
  };
  if (preferredPort && await usable(preferredPort)) return preferredPort;
  for (let p = rt.HARNESS_PORT_START; p <= rt.HARNESS_PORT_END; p++) { if (await usable(p)) return p; }
  const e = new Error("no free card port in " + rt.HARNESS_PORT_START + "-" + rt.HARNESS_PORT_END); e.status = 503; throw e;
}

function createError(message, status) { const e = new Error(message); e.status = status; return e; }

async function createCard(body) {
  const rawName = String(body.name == null ? "" : body.name).trim();
  if (!rawName) throw createError("name is required (e.g. writer)", 400);
  // Harness naming rule: card/container name = <port>-<name>; the caller supplies the name suffix (e.g. "writer"),
  // or a full "<5-digit port>-<name>" (honoured when that port is free).
  let preferredPort = null; let suffixRaw = rawName;
  const mFull = rawName.match(/^(\d{5})-(.+)$/);
  if (mFull) { preferredPort = Number(mFull[1]); suffixRaw = mFull[2]; }
  const suffix = rt.sanitizeNamePart(suffixRaw);
  if (!suffix || !rt.validName(suffix)) throw createError("invalid name: use lowercase letters, digits and hyphens (e.g. writer)", 400);
  // 创建类型只有两种真实选项：容器卡片(container/docker，默认) 与 native卡片(native)。
  // 旧类型名 claude/ollama/openclaw 兼容映射为 native。
  let type = String(body.type || body.agent_type || "container").trim().toLowerCase().slice(0, 64) || "container";
  if (type !== "container" && type !== "native") type = "native";
  const runtimeRaw = body.runtime == null ? "" : String(body.runtime).trim().toLowerCase();
  const imageIn = typeof body.image === "string" ? body.image.trim() : "";
  let runtime;
  if (runtimeRaw === "docker" || runtimeRaw === "container") runtime = "docker";
  else if (runtimeRaw === "native" || runtimeRaw === "process") runtime = "native";
  else if (runtimeRaw) throw createError("runtime must be \"native\" or \"docker\"", 400);
  else runtime = (imageIn || type === "container") ? "docker" : "native";
  type = runtime === "docker" ? "container" : "native";
  let command = null;
  if (body.command != null && body.command !== "") {
    if (Array.isArray(body.command) && body.command.every(x => typeof x === "string")) command = body.command.slice();
    else if (typeof body.command === "string" && body.command.trim()) command = [body.command.trim()];
    else throw createError("command must be an array of strings (e.g. [\"node\",\"/workspaces/<name>/card.js\"])", 400);
  }
  let runCommand = null;
  if (body.runCommand != null && body.runCommand !== "") {
    if (Array.isArray(body.runCommand) && body.runCommand.every(x => typeof x === "string")) runCommand = body.runCommand.slice();
    else throw createError("runCommand must be an array of strings (e.g. [\"python3\",\"app.py\"], native cards only)", 400);
  }
  let image = null;
  if (runtime === "docker") {
    image = imageIn || rt.DEFAULT_DOCKER_IMAGE; // 默认 harness 同款镜像，用镜像自带 cmd（sshd/start.sh/watchdog）
  }
  const rawCpu = body.cpu_cores == null || body.cpu_cores === "" ? 4 : Number(body.cpu_cores);
  if (!Number.isInteger(rawCpu) || rawCpu <= 0) throw createError("cpu_cores must be a positive integer", 400);
  const llmHub = true; // 容器卡片即接入 LLM Hub（无开关）；native 卡同样接入

  return await rt.withLock(async () => {
    const cards = rt.loadCards();
    const port = await pickPort(cards, preferredPort);
    const name = port + "-" + suffix;
    if (cards[name]) throw createError("card already exists: " + name, 409);
    if (runtime === "docker") {
      if (!(await rt.ensureDocker())) throw createError("docker unavailable; cannot create a docker card (normal creation uses a native card; background containers are discovered automatically)", 503);
      if (await rt.dockerInspect(name)) throw createError("docker container name already exists: " + name, 409);
    }
    const card = rt.normalizeCard(name, {
      name, port, workspace: rt.workspaceFor(name), createdAt: rt.nowIso(), type, runtime, llmHub, runCommand,
      llmProfile: rt.DEFAULT_LLM_PROFILE, image, command, cpu_cores: rawCpu, extraPorts: [], state: "idle",
      thinkingLevel: rt.currentThinking(),
    });
    rt.ensureWorkspace(card, { seedHarness: runtime === "docker" });
    const token = llmHub ? rt.rotateToken(name, card.llmProfile) : null;
    try {
      if (runtime === "docker") {
        const run = await rt.dockerRunCard(card, token);
        if (!run.ok) throw createError(run.error || "docker run failed", 502);
        card.dockerId = run.id || null;
      } else {
        await rt.spawnNative(card, token);
      }
      cards[name] = card; rt.saveCards(cards);
      const st = await rt.waitCardReady(card, runtime === "docker" ? 30000 : 10000);
      if (runtime === "docker" && !st.running) {
        const logs = await rt.getLogs(card, 40);
        throw createError("container did not stay running" + (logs ? ": " + logs.slice(-600) : ""), 502);
      }
      if (runtime === "native" && !st.running) {
        const logs = rt.readTailLines(rt.logFile(name), 40);
        throw createError("native card failed to start" + (logs ? ": " + logs.slice(-600) : ""), 502);
      }
      card.updatedAt = rt.nowIso(); cards[name] = card; rt.saveCards(cards);
      frpc.schedule("create:" + name);
      return { card, status: st.status, health: st.health, requested_name: rawName };
    } catch (e) {
      rt.revokeToken(name);
      try { if (runtime === "docker") await rt.removeRuntime(card); else await rt.stopNative(card); } catch {}
      const cur = rt.loadCards(); if (cur[name]) { delete cur[name]; rt.saveCards(cur); }
      if (!e.status) e.status = 500;
      throw e;
    }
  }, 240000);
}

async function setLlmHub(name, value) {
  if (value === undefined || value === null) throw createError("llmHub (boolean) is required", 400);
  const next = toBool(value);
  if (next === undefined) throw createError("llmHub must be a boolean", 400);
  return await rt.withLock(async () => {
    const cards = rt.loadCards(); const card = cards[name];
    if (!card) throw createError("card not found: " + name, 404);
    if (card.llmHub === next) return { changed: false, card, status: await rt.cardStatus(card) };
    const prevToken = rt.tokenFor(name);
    const prev = { llmHub: card.llmHub, llmProfile: card.llmProfile, llmProfileExplicit: card.llmProfileExplicit, thinkingLevel: card.thinkingLevel };
    card.llmHub = next;
    if (next) rt.rotateToken(name, card.llmProfile);
    cards[name] = card; rt.saveCards(cards);
    try {
      const st = await rt.applyCard(card);
      card.updatedAt = rt.nowIso(); cards[name] = card; rt.saveCards(cards);
      if (!next) rt.revokeToken(name);
      return { changed: true, card, status: st };
    } catch (e) {
      Object.assign(card, prev);
      if (prevToken) { const t = rt.loadTokens(); t[name] = { token: prevToken, profile: card.llmProfile, createdAt: rt.nowIso() }; rt.saveTokens(t); }
      else rt.revokeToken(name);
      cards[name] = card; rt.saveCards(cards);
      if (!e.status) e.status = 500;
      throw e;
    }
  }, 240000);
}

async function switchModel(name, profileName) {
  if (!profileName || !LLM_PROFILES[profileName]) throw createError("unknown profile: " + (profileName || "") + " (available: " + Object.keys(LLM_PROFILES).join(", ") + ")", 400);
  return await rt.withLock(async () => {
    const cards = rt.loadCards(); const card = cards[name];
    if (!card) throw createError("card not found: " + name, 404);
    if (!card.llmHub) throw createError("llm-hub is disabled for this card; enable it first via POST /api/agents/" + name + "/llm-hub {\"llmHub\":true}", 409);
    const prev = { llmProfile: card.llmProfile, llmProfileExplicit: card.llmProfileExplicit, thinkingLevel: card.thinkingLevel };
    card.llmProfile = profileName; card.llmProfileExplicit = true;
    cards[name] = card; rt.saveCards(cards);
    const t = rt.loadTokens(); if (t[name]) { t[name].profile = profileName; rt.saveTokens(t); }
    try {
      const st = await rt.applyCard(card);
      card.updatedAt = rt.nowIso(); cards[name] = card; rt.saveCards(cards);
      return { card, status: st };
    } catch (e) {
      Object.assign(card, prev); cards[name] = card; rt.saveCards(cards);
      if (!e.status) e.status = 500; throw e;
    }
  }, 240000);
}

async function restartAgent(name) {
  return await rt.withLock(async () => {
    const cards = rt.loadCards(); const card = cards[name];
    if (!card) throw createError("card not found: " + name, 404);
    const st = await rt.restartCard(card);
    card.updatedAt = rt.nowIso(); cards[name] = card; rt.saveCards(cards);
    return { card, status: st };
  }, 180000);
}

async function recreateAgent(name, body) {
  return await rt.withLock(async () => {
    const cards = rt.loadCards(); const card = cards[name];
    if (!card) throw createError("card not found: " + name, 404);
    if (body && body.cpu_cores != null && body.cpu_cores !== "") {
      const cpu = Number(body.cpu_cores);
      if (!Number.isInteger(cpu) || cpu <= 0) throw createError("cpu_cores must be a positive integer", 400);
      card.cpu_cores = cpu;
    }
    cards[name] = card; rt.saveCards(cards);
    const st = await rt.applyCard(card);
    card.updatedAt = rt.nowIso(); cards[name] = card; rt.saveCards(cards);
    return { card, status: st };
  }, 240000);
}

async function deleteAgent(name) {
  return await rt.withLock(async () => {
    const cards = rt.loadCards(); const card = cards[name];
    if (!card) throw createError("card not found: " + name, 404);
    const res = await rt.removeRuntime(card);
    rt.revokeToken(name);
    const tools = rt.loadTools(); if (tools[name]) { delete tools[name]; rt.saveTools(tools); }
    delete cards[name]; rt.saveCards(cards);
    frpc.schedule("delete:" + name);
    return { card, removed: res.removed, warning: res.warning || null };
  }, 90000);
}

async function setCardState(name, state) {
  await rt.withLock(async () => {
    const cards = rt.loadCards();
    if (!cards[name]) return;
    cards[name].state = state; cards[name].updatedAt = rt.nowIso(); rt.saveCards(cards);
  });
}

// ---------- chat / ask ----------
const pendingImages = new Map();

// In-container path of a card-workspace-relative file. Harmony-native cards mount the workspace at
// /workspaces/<name>; harness-family cards (e.g. 20081-oes, 2026-12-24) mount it at
// /home/agent/.claude/workspace/project. Resolve from the card's recorded runSpec binds.
function cardContainerPath(card, rel) {
  const name = (card && card.name) || "";
  const binds = Array.isArray(card && card.runSpec && card.runSpec.binds) ? card.runSpec.binds : [];
  for (const b of binds) {
    const dest = String((b && b.dest) || "");
    if (dest && dest === "/workspaces/" + name) return "/workspaces/" + name + "/" + rel;
  }
  for (const b of binds) {
    const dest = String((b && b.dest) || "");
    if (dest && dest.endsWith("/workspace/project")) return dest + "/" + rel;
  }
  return "/workspaces/" + name + "/" + rel;
}

async function sendMessage(name, body) {
  const cards = rt.loadCards(); const card = cards[name];
  if (!card) throw createError("card not found: " + name, 404);
  const message = String(body.message == null ? "" : body.message).trim();
  const withImage = body.with_image === true || body.with_image === "true";
  const pend = pendingImages.get(name) || null;
  let content = message;
  if (withImage && pend) content = (message ? message + "\n" : "") + "[图片: " + cardContainerPath(card, "uploads/" + pend) + "]";
  if (!content) throw createError("message is required", 400);
  rt.appendLog(rt.chatLogFile(name), "[" + rt.tag() + "] $ " + (message || "(仅图片)"));
  const history = rt.loadChat(name);
  const userMsg = { role: "user", content };
  const sentAt = rt.nowIso();
  if (card.llmHub && process.env.HARMONY_LLM_HUB_CHAT === "1") {
    const profile = card.llmProfileExplicit ? card.llmProfile : currentLlmProfile();
    const system = rt.readClaudeAgent(card).trim() || undefined;
    const out = await llmChat(profile, [...history, userMsg], Number(body.max_tokens || 1024), system);
    if (!out.ok) {
      rt.appendLog(rt.chatLogFile(name), "[" + rt.tag() + "] [llm-hub:" + profile + "] ERROR: " + (out.error || ("HTTP " + out.status)));
      await setCardState(name, "idle");
      throw createError("llm-hub request failed: " + (out.error || ("HTTP " + out.status)), 502);
    }
    const reply = out.text || "(无输出)";
    rt.appendLog(rt.chatLogFile(name), "[" + rt.tag() + "] [llm-hub:" + profile + "] " + reply);
    rt.saveChat(name, [...history, userMsg, { role: "assistant", content: reply }]);
    await setCardState(name, "idle");
    return { ok: true, container_name: name, name, message, agent_type: card.type, sent_at: sentAt, response: reply, profile, model: LLM_PROFILES[profile].model, llmHub: true, via: "llm-hub" };
  }
  let result;
  try {
    const _askHost = card.runtime === "docker" ? (process.env.HARMONY_ASK_HOST || "host.docker.internal") : "127.0.0.1";
    result = await fetch("http://" + _askHost + ":" + card.port + "/ask/claude", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: content, with_image: withImage }), signal: AbortSignal.timeout(600000),
    });
  } catch (e) {
    if (card.llmHub) { process.env.HARMONY_LLM_HUB_CHAT = "1"; try { return await sendMessage(name, body); } finally { delete process.env.HARMONY_LLM_HUB_CHAT; } }
    const msg = String(e && e.message || e);
    rt.appendLog(rt.chatLogFile(name), "[" + rt.tag() + "] [card] ERROR: " + msg);
    await setCardState(name, "idle");
    throw createError("卡片未接入 llm-hub，且无法访问卡片自身的 POST /ask/claude（" + msg + "）。可开启 llmHub 开关，或在卡片内实现 /ask/claude。", 409);
  }
  const raw = await result.text();
  const ctype = String(result.headers.get("content-type") || "");
  const jsonLike = /json/i.test(ctype);
  let data = null;
  if (jsonLike) { try { data = JSON.parse(raw); } catch { data = null; } }
  const detail = ((data && data.error) || raw.replace(/\s+/g, " ").trim()).slice(0, 160);
  // Any image may answer with 404/405/501/503 or a non-JSON error page when it has no /ask/claude.
  const noEndpoint = [404, 405, 501, 503].includes(result.status);
  if (noEndpoint || !result.ok) {
    rt.appendLog(rt.chatLogFile(name), "[" + rt.tag() + "] [card] ERROR: HTTP " + result.status + " " + detail);
    await setCardState(name, "idle");
    if (noEndpoint) {
      if (card.llmHub) { process.env.HARMONY_LLM_HUB_CHAT = "1"; try { return await sendMessage(name, body); } finally { delete process.env.HARMONY_LLM_HUB_CHAT; } }
      throw createError("卡片未接入 llm-hub，且卡片自身没有可用的 POST /ask/claude（HTTP " + result.status + (detail ? "：" + detail : "") + "）。可开启 llmHub 开关，或在卡片内实现 /ask/claude。", 409);
    }
    throw createError("卡片 /ask/claude 失败：HTTP " + result.status + " " + detail, 502);
  }
  let reply = "";
  if (jsonLike) {
    if (!data) { rt.appendLog(rt.chatLogFile(name), "[" + rt.tag() + "] [card] ERROR: invalid JSON from /ask/claude"); await setCardState(name, "idle"); throw createError("卡片 /ask/claude 返回了无效 JSON", 502); }
    reply = String(data.reply || data.response || data.text || data.output || "");
  } else {
    reply = raw.trim();
  }
  if (!reply) { rt.appendLog(rt.chatLogFile(name), "[" + rt.tag() + "] [card] ERROR: empty reply from /ask/claude"); await setCardState(name, "idle"); throw createError("卡片 /ask/claude 返回空内容", 502); }
  rt.appendLog(rt.chatLogFile(name), "[" + rt.tag() + "] [card] " + reply);
  rt.saveChat(name, [...history, userMsg, { role: "assistant", content: reply }]);
  await setCardState(name, "idle");
  return { ok: true, container_name: name, name, message, agent_type: card.type, sent_at: sentAt, response: reply, llmHub: false, via: "card" };
}

async function claudeAsk(body) {
  const message = String(body.message || body.prompt || "").trim();
  if (!message) throw createError("message is required", 400);
  const profile = LLM_PROFILES[body.profile] ? body.profile : currentLlmProfile();
  const cardName = body.card || body.name || body.container_name || "";
  const cards = rt.loadCards(); const card = cardName ? cards[String(cardName)] : null;
  let system = "";
  if (card) system = rt.readClaudeAgent(card).trim();
  if (body.system) system = (system ? system + "\n\n" : "") + String(body.system);
  let userContent = message;
  if (body.img) {
    const m = String(body.img).match(/^data:([^;]+);base64,(.*)$/s);
    if (m) userContent = [{ type: "text", text: message }, { type: "image", source: { type: "base64", media_type: m[1], data: m[2] } }];
  }
  const out = await llmChat(profile, [{ role: "user", content: userContent }], Number(body.max_tokens || 1024), system || undefined);
  if (!out.ok) { const e = createError("llm request failed: " + (out.error || ("HTTP " + out.status)), 502); e.detail = out.raw; throw e; }
  const text = out.text || "(无输出)";
  if (card) {
    rt.appendLog(rt.chatLogFile(card.name), "[" + rt.tag() + "] $ " + message);
    rt.appendLog(rt.chatLogFile(card.name), "[" + rt.tag() + "] [claude-ask:" + out.profile + "] " + text);
    const hist = rt.loadChat(card.name);
    rt.saveChat(card.name, [...hist, { role: "user", content: message }, { role: "assistant", content: text }]);
  }
  return { response: text, reply: text, profile: out.profile, model: LLM_PROFILES[out.profile].model, card: card ? card.name : undefined };
}

async function llmHubAsk(req, body) {
  const tok = readHubToken(req);
  const rec = rt.cardByToken(tok);
  if (!rec) throw createError("invalid or missing hub token (x-harmony-hub-token / Authorization: Bearer)", 401);
  const cards = rt.loadCards(); const card = cards[rec.name];
  if (!card || !card.llmHub) throw createError("hub token is not active (llm-hub disabled or card removed)", 401);
  const messages = Array.isArray(body.messages) && body.messages.length ? body.messages : (body.message || body.prompt ? [{ role: "user", content: String(body.message || body.prompt) }] : []);
  if (!messages.length) throw createError("messages or prompt required", 400);
  let profileName;
  if (body.profile && LLM_PROFILES[body.profile]) profileName = body.profile;
  else if (card.llmProfileExplicit && LLM_PROFILES[card.llmProfile]) profileName = card.llmProfile;
  else profileName = currentLlmProfile();
  let system = body.system;
  if (!system) { const ca = rt.readClaudeAgent(card).trim(); if (ca) system = ca; }
  const out = await llmChat(profileName, messages, Number(body.max_tokens || 1024), system || undefined);
  if (!out.ok) { const e = createError("llm request failed: " + (out.error || ("HTTP " + out.status)), 502); e.detail = out.raw; throw e; }
  return { ok: true, profile: out.profile, model: out.model, text: out.text, reply: out.text, card: card.name, llmProfileEnv: card.llmProfile };
}

// ---------- current model (harness-compatible shape) ----------
function currentModelInfo(card) {
  const profiles = Object.keys(LLM_PROFILES);
  const current = currentLlmProfile();
  if (card.llmHub) {
    const eff = card.llmProfileExplicit ? card.llmProfile : current;
    const p = LLM_PROFILES[eff] || LLM_PROFILES[current];
    const base = { base_url: p.base_url, model_id: p.model, provider_name: "harmony-llm-hub", profile: eff, profile_label: eff };
    return {
      base_url: p.base_url, config_base_url: p.base_url, env_base_url: p.base_url, default_base_url: p.base_url, default_model_id: p.model,
      model: p.model, model_id: p.model, model_source: "harmony hub /api/llm-hub/ask（HARMONY_LLM_HUB_* 注入卡片）",
      provider_name: "harmony-llm-hub", primary_model: p.model, profile: eff, profile_label: eff,
      configured: { ...base, source: "hub gateway profile" },
      effective: { ...base, source: "hub llm-gateway（HARMONY_LLM_HUB_PROFILE=" + card.llmProfile + "）" },
      gateway: { ok: true, name: "harmony-llm-hub", profile: eff, model: p.model, base_url: p.base_url },
      in_sync: true, is_default_config: false, profiles, warnings: [],
      source: "harmony hub llm-gateway（llmHub 已接入；环境变量 HARMONY_LLM_HUB_URL/TOKEN/PROFILE 已注入；token 不对外暴露）",
      llmHub: true, llmProfile: card.llmProfile, llmProfileExplicit: card.llmProfileExplicit, runtime: card.runtime,
    };
  }
  return {
    base_url: "", config_base_url: "", env_base_url: "", default_base_url: "", default_model_id: "",
    model: "未接入 llm-hub", model_id: "未接入 llm-hub", model_source: "none", provider_name: "", primary_model: "",
    profile: "", profile_label: "未接入 llm-hub", configured: null, effective: null,
    gateway: { ok: false, name: "harmony-llm-hub" },
    in_sync: true, is_default_config: false, profiles,
    warnings: [card.discovered
      ? (card.discovery === "port"
        ? "该卡片为端口扫描发现的外部服务（external）；未接入 llm-hub。llmHub 开关对端口扫描卡不可用（无法重建/注入 env）；如需 LLM Hub，请由创建者注入 HARMONY_LLM_HUB_*，或在服务内实现 POST /ask/claude。"
        : "该发现卡片（discovered docker）未接入 llm-hub；可在卡片上开启 llmHub 开关（hub 将按发现时保存的 runSpec 重建容器并注入 HARMONY_LLM_HUB_*）。")
      : "该卡片未接入 llm-hub（未注入 HARMONY_LLM_HUB_*）；可在卡片上开启 llmHub 开关后使用平台 LLM。"],
    source: card.discovered ? "harmony hub（发现卡/未接入 llm-hub）" : "harmony hub（卡片未接入 llm-hub）",
    llmHub: false, llmProfile: null, llmProfileExplicit: false, runtime: card.runtime,
  };
}

// ---------- ports ----------
const portsJobs = new Map();
function portsState(card) {
  // Discovered docker cards expose the real bindings captured from docker inspect; port-scanned cards use 8082:<port>.
  if (card.discovered && card.runSpec && Array.isArray(card.runSpec.ports) && card.runSpec.ports.length) {
    const pub = card.runSpec.ports;
    const pref = pub.find(p => p.host === card.port && p.container === rt.SERVICE_PORT) || pub.find(p => p.host === card.port) || pub[0];
    const others = pub.filter(p => p !== pref);
    const primary = { container: pref.container, host: pref.host, mapping: pref.container + ":" + pref.host, proto: pref.proto || "tcp" };
    const extra = others.map(p => p.container + ":" + p.host);
    return { ok: true, container: card.name, service_port: rt.SERVICE_PORT, primary, extra, bindings: [primary.mapping, ...extra], discovered: true, job: portsJobs.get(card.name) || null };
  }
  return {
    ok: true, container: card.name, service_port: rt.SERVICE_PORT,
    primary: { container: rt.SERVICE_PORT, host: card.port, mapping: rt.SERVICE_PORT + ":" + card.port },
    extra: card.extraPorts || [],
    bindings: [rt.SERVICE_PORT + ":" + card.port, ...(card.extraPorts || [])],
    discovered: card.discovered === true,
    job: portsJobs.get(card.name) || null,
  };
}
async function updatePorts(name, ports) {
  if (!Array.isArray(ports)) throw createError("ports must be an array like [\"8080:19112\"]", 400);
  const clean = [];
  for (const raw of ports) {
    const s = String(raw == null ? "" : raw).trim();
    if (!/^\d{1,5}:\d{1,5}$/.test(s)) throw createError("invalid port mapping: " + s + " (expected containerPort:hostPort)", 400);
    const [cp, hp] = s.split(":").map(Number);
    if (cp < 1 || cp > 65535 || hp < 1 || hp > 65535) throw createError("port out of range: " + s, 400);
    if (cp === rt.SERVICE_PORT) throw createError("container port 8082 is the primary service port; it is mapped to the card host_port automatically", 400);
    clean.push(cp + ":" + hp);
  }
  if (new Set(clean).size !== clean.length) throw createError("duplicate port mappings", 400);
  // 2026-12-30: this save must hold the cards lock. Discovery scans hold the
  // lock for their whole scan (~12s while a wedged container's inspect times
  // out) and saveCards() their start-of-scan snapshot at the end; an unlocked
  // extraPorts save landing mid-scan was silently overwritten back to []
  // (20089-h3upscale 8083:20090 swallowed twice).
  const saved = await rt.withLock(async () => {
    const cards = rt.loadCards(); const card = cards[name];
    if (!card) throw createError("card not found: " + name, 404);
    if (card.discovered) throw createError("discovered card: host/container port mappings are owned by the container/process creator; change them there and harmony will re-discover (hub does not recreate discovered containers for port edits)", 409);
    const used = new Set(Object.values(cards).map(c => Number(c.port)));
    for (const p of clean) {
      const hp = Number(p.split(":")[1]);
      if (used.has(hp) || [19080, 8443, 8080, 19091, 20000, 20080, 20091].includes(hp)) throw createError("host port already in use: " + hp, 409);
    }
    const prev = (card.extraPorts || []).slice();
    card.extraPorts = clean; card.updatedAt = rt.nowIso(); cards[name] = card; rt.saveCards(cards);
    return { prev, native: card.runtime === "native" };
  }, 240000);
  const prev = saved.prev;
  if (saved.native) {
    portsJobs.set(name, { status: "done", steps: ["native 卡片不重建进程；附加端口需业务进程自行监听（hub 仅记录映射）"], error: null, startedAt: rt.nowIso(), finishedAt: rt.nowIso() });
    frpc.schedule("ports:" + name);
    return { ok: true, mappings: clean };
  }
  const job = { status: "running", steps: ["保存端口配置"], error: null, startedAt: rt.nowIso() };
  portsJobs.set(name, job);
  (async () => {
    try {
      await rt.withLock(async () => {
        const cur = rt.loadCards(); const c = cur[name];
        if (!c) throw new Error("card not found");
        job.steps.push("重建容器（应用端口映射）");
        const st = await rt.applyCard(c);
        c.updatedAt = rt.nowIso(); cur[name] = c; rt.saveCards(cur);
        job.steps.push("等待 /health");
        if (st.health !== "healthy") job.steps.push("注意：/health 未在 30s 内返回 200");
        job.status = "done"; job.finishedAt = rt.nowIso();
      }, 240000);
      frpc.schedule("ports:" + name);
    } catch (e) {
      job.status = "error"; job.error = String(e && e.message || e); job.finishedAt = rt.nowIso();
      try { await rt.withLock(async () => { const cur = rt.loadCards(); if (cur[name]) { cur[name].extraPorts = prev; rt.saveCards(cur); } }, 240000); } catch {}
      frpc.schedule("ports:" + name);
    }
  })();
  return { ok: true, mappings: clean, job };
}

// ---------- thinking level ----------
async function thinkingPending(level) {
  const pending = [];
  for (const card of Object.values(rt.loadCards())) {
    if (!card.thinkingLevel || card.thinkingLevel === level) continue;
    const st = await rt.cardStatus(card);
    if (st.running) pending.push(card.name);
  }
  return pending;
}

// ---------- tool registry (register button) ----------
function toolRecord(card, origin) {
  return {
    tool_name: card.name, name: card.name, container_name: card.name, display_name: card.name,
    port: card.port, host_port: card.port, agent_type: card.type, runtime: card.runtime, llmHub: card.llmHub,
    url: cardUrl(origin, card.name), description: "Harmony card " + card.name,
    doc_md: "# " + card.name + "\n\nHarmony card (`" + card.runtime + "` runtime).\n\n- Entry: " + cardUrl(origin, card.name) + "\n- Health: GET /health on 0.0.0.0:8082 inside the card / host_port " + card.port + "\n- LLM Hub: " + (card.llmHub ? "enabled" : "disabled") + "\n- Chat: POST /api/agents/" + card.name + "/send-message\n",
    registered_at: rt.nowIso(),
  };
}

// ---------- UI serving ----------
const MIME = { ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8", ".mjs": "application/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".svg": "image/svg+xml", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".map": "application/json", ".txt": "text/plain; charset=utf-8" };
function serveFile(res, file) {
  try {
    const data = fs.readFileSync(file);
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, { "content-type": MIME[ext] || "application/octet-stream", "content-length": data.length, "cache-control": "no-store" });
    res.end(data); return true;
  } catch { return false; }
}
function safeJoin(base, rel) { const target = path.resolve(base, rel); if (target !== base && !target.startsWith(base + path.sep)) return null; return target; }
async function serveUiStatic(req, res, url) {
  const idx = path.join(UI_DIR, "index.html");
  const hasUi = fs.existsSync(idx);
  if (!hasUi) {
    const hubUiFile = path.join(ROOT, "hub-ui.js");
    if (fs.existsSync(hubUiFile) && (url.pathname === "/" || url.pathname === "/hub/v1/ui")) {
      try {
        const mod = require(hubUiFile);
        if (typeof mod === "function") { const handled = await mod(req, res, url); if (handled) return true; }
        else if (mod && typeof mod.handle === "function") { const handled = await mod.handle(req, res, url); if (handled) return true; }
        else if (mod && mod.html) { const html = typeof mod.html === "function" ? await mod.html(req, url) : mod.html; if (html) { send(res, 200, html, "text/html; charset=utf-8"); return true; } }
      } catch (e) { console.error("hub-ui.js failed:", e && e.message || e); }
    }
    return false;
  }
  if (url.pathname === "/" || url.pathname === "/hub/v1/ui") { serveFile(res, idx); return true; }
  // 19081-style hub tools page hook: drop ui/tools.html and GET /tools serves it (falls back to SPA index below).
  if (url.pathname === "/tools" || url.pathname === "/tools/") {
    const toolsPage = path.join(UI_DIR, "tools.html");
    if (fs.existsSync(toolsPage)) { serveFile(res, toolsPage); return true; }
  }
  let rel = url.pathname.replace(/^\/+/, "");
  if (url.pathname.startsWith("/static/")) rel = "static/" + url.pathname.slice("/static/".length);
  else if (url.pathname.startsWith("/ui/")) rel = url.pathname.slice("/ui/".length);
  else if (url.pathname === "/hub-ui.js") rel = "hub-ui.js";
  let decoded; try { decoded = decodeURIComponent(rel); } catch { decoded = rel; }
  const target = safeJoin(UI_DIR, decoded);
  if (target && fs.existsSync(target) && fs.statSync(target).isFile()) { serveFile(res, target); return true; }
  if (!path.extname(decoded)) { serveFile(res, idx); return true; }
  return false;
}

function hubPage(cards, req) {
  const origin = requestOrigin(req);
  const rows = Object.values(cards).map(c =>
    "<tr><td><code>" + htmlEsc(c.name) + "</code></td><td>" + htmlEsc(c.type) + "</td><td>" + htmlEsc(c.runtime) + "</td><td>" + c.port + "</td><td>" + (c.llmHub ? "on" : "off") + "</td><td><a href=\"" + cardUrl(origin, c.name) + "\">open</a></td><td><a href=\"/hub/v1/fs/" + encodeURIComponent(c.name) + "/README.txt\">readme</a></td></tr>").join("");
  return "<!doctype html><meta charset=\"utf-8\"><title>HARMONY HUB (fallback)</title>" +
    "<style>body{font-family:ui-monospace,Menlo,monospace;background:#191919;color:#e8e8e8;margin:2rem}code{color:#7fd1ff}a{color:#9ad7ff}table{border-collapse:collapse;width:100%}td,th{padding:.6rem;border-bottom:1px solid #3a3a3a;text-align:left}h1{letter-spacing:.12em}</style>" +
    "<h1>HARMONY HUB <small style=\"font-size:.45em;color:#888\">fallback UI (ui/index.html not found)</small></h1>" +
    "<p>Hub API: <code>/api/agents</code> · <code>/hub/v1/cards</code> · Edge: <code>" + htmlEsc(origin.origin) + "</code> · Domain: <code>*." + htmlEsc(origin.domain) + "</code></p>" +
    "<table><tr><th>card</th><th>type</th><th>runtime</th><th>port</th><th>llm-hub</th><th>edge</th><th>workspace</th></tr>" + (rows || "<tr><td colspan=\"7\">no cards yet</td></tr>") + "</table>" +
    "<p>LLM profile: <code>" + htmlEsc(currentLlmProfile()) + "</code> · models: " + Object.keys(LLM_PROFILES).map(htmlEsc).join(", ") + "</p>";
}

// ---------- best-effort console page (iframe target for SSH button) ----------
function sshTerminalHtml(card, origin) {
  const url = cardUrl(origin, card.name);
  const nameJs = JSON.stringify(card.name);
  const badge = card.runtime + " · llmHub: " + (card.llmHub ? "on" : "off") + " · health: " + htmlEsc(card.name ? "" : "");
  const esc = htmlEsc;
  return [
    "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>SSH - " + esc(card.name) + "</title>",
    "<style>body{margin:0;background:#0b0f16;color:#d7e0ea;font:13px/1.5 ui-monospace,Menlo,Consolas,monospace}.wrap{display:flex;flex-direction:column;height:100vh}.bar{padding:8px 12px;background:#111827;border-bottom:1px solid #1f2937;color:#93c5fd}.bar small{color:#6b7280;margin-left:8px}#out{flex:1;margin:0;padding:12px;overflow:auto;white-space:pre-wrap;word-break:break-word}#in{display:flex;gap:8px;padding:10px 12px;border-top:1px solid #1f2937;background:#0f172a}#cmd{flex:1;background:#0b0f16;color:#d7e0ea;border:1px solid #334155;border-radius:6px;padding:6px 8px;font:inherit}#run{background:#1d4ed8;color:#fff;border:0;border-radius:6px;padding:6px 14px;cursor:pointer}.hint{color:#64748b;font-size:11px;padding:4px 12px 6px}</style></head><body>",
    "<div class=\"wrap\"><div class=\"bar\"><b>" + esc(card.name) + "</b><small>hub 卡片控制台 · " + esc(card.runtime) + " · llmHub: " + (card.llmHub ? "on" : "off") + " · <a href=\"" + esc(url) + "\" target=\"_blank\" style=\"color:#93c5fd\">打开卡片</a></small></div>",
    "<pre id=\"out\">加载日志…</pre>",
    "<div class=\"hint\">容器卡：docker exec（镜像内无 /bin/sh 时不可用，任意镜像不保证 shell）；native 卡不支持 shell。完整 SSH 终端（hub-ssh/cardlet）尚未接入，此处为 best-effort 控制台，日志/健康/重启不受影响。</div>",
    "<div id=\"in\"><span>$</span><input id=\"cmd\" placeholder=\"输入命令并回车（docker 卡可用；如 ls -la /workspaces/" + esc(card.name) + "）\" autocomplete=\"off\"><button id=\"run\">执行</button></div></div>",
    "<script>const NAME=" + nameJs + ";const out=document.getElementById('out');const cmd=document.getElementById('cmd');async function loadLogs(){try{const r=await fetch('/api/agents/'+encodeURIComponent(NAME)+'/logs?tail=200',{cache:'no-store'});const d=await r.json();out.textContent=d.logs||'(no logs)';out.scrollTop=out.scrollHeight;}catch(e){out.textContent='加载日志失败: '+e;}}async function run(){const c=(cmd.value||'').trim();if(!c)return;cmd.value='';out.textContent+='\\n$ '+c+'\\n';try{const r=await fetch('/api/agents/'+encodeURIComponent(NAME)+'/exec',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cmd:c})});const d=await r.json();if(d.output)out.textContent+=d.output+'\\n';if(d.error)out.textContent+='[!] '+d.error+'\\n';}catch(e){out.textContent+='[!] '+e+'\\n';}out.scrollTop=out.scrollHeight;}document.getElementById('run').onclick=run;cmd.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();run();}});loadLogs();</script></body></html>",
  ].join("\n");
}

// ---------- 19081-style /p/<name>/ same-origin reverse proxy ----------
// Strips the /p/<name> prefix, keeps rest+query, forwards method/headers/body, streams the response.
// The hub control token (query token / ctl_token cookie / X-Control-Token) is never forwarded to the card.
function proxyToolRequest(req, res, pname, rest, parsedUrl) {
  const tools = rt.loadTools();
  let tool = tools[pname] || null;
  if (!tool) { for (const t of Object.values(tools)) { if (t && (t.name === pname || t.tool_name === pname)) { tool = t; break; } } }
  if (!tool) {
    return send(res, 404, "<!doctype html><meta charset=\"utf-8\"><title>404 - tool not found</title><body style=\"font-family:system-ui;background:#0f1419;color:#e6e6e6;padding:3rem\"><h1>404</h1><p>工具不存在：" + htmlEsc(pname) + "（未注册到 /api/tools registry；可先在卡片上点「注册」）</p></body>", "text/html; charset=utf-8");
  }
  const pnum = Number(tool.host_port != null ? tool.host_port : tool.port);
  let base = null;
  if (Number.isFinite(pnum) && pnum > 0) {
    // Docker-card ports are published on the Windows host -> reach via host.docker.internal from inside the
    // hub container; native cards run in this container -> loopback. (2026-12-20 containerization)
    const upHost = tool.runtime === "docker" ? (process.env.HARMONY_PROXY_DOCKER_HOST || "host.docker.internal") : "127.0.0.1";
    base = { protocol: "http:", hostname: upHost, port: pnum, basePath: "" };
  } else if (tool.url && /^https?:\/\//i.test(String(tool.url))) {
    try {
      const u = new URL(String(tool.url));
      const localHosts = ["127.0.0.1", "localhost", "::1", "0.0.0.0"];
      if (!localHosts.includes(u.hostname)) base = { protocol: u.protocol, hostname: u.hostname, port: u.port ? Number(u.port) : (u.protocol === "https:" ? 443 : 80), basePath: u.pathname.replace(/\/+$/, "") };
    } catch {}
  }
  if (!base) return send(res, 502, JSON.stringify({ error: "tool has no reachable host_port/port or external url", name: pname }));
  let qs = parsedUrl.search || "";
  if (CONTROL_TOKEN) {
    try { const sp = new URLSearchParams(parsedUrl.search); if (sp.get("token") === CONTROL_TOKEN) sp.delete("token"); const s = sp.toString(); qs = s ? "?" + s : ""; } catch {}
  }
  const restPath = rest && rest.startsWith("/") ? rest : "/" + (rest || "");
  const targetPath = (base.basePath || "") + restPath + qs;
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) {
    const lk = k.toLowerCase();
    if (["host", "connection", "cookie", "x-control-token", "x-harmony-hub-token", "content-length"].includes(lk)) continue;
    if (lk === "authorization") { const sv = String(v); if (CONTROL_TOKEN && (sv === "Bearer " + CONTROL_TOKEN || sv === CONTROL_TOKEN)) continue; }
    headers[k] = v;
  }
  const defaultPort = (base.protocol === "http:" && base.port === 80) || (base.protocol === "https:" && base.port === 443);
  headers.host = base.hostname + (defaultPort ? "" : ":" + base.port);
  if (req.headers["content-length"] != null) headers["content-length"] = req.headers["content-length"];
  headers["x-forwarded-prefix"] = "/p/" + pname;
  const mod = base.protocol === "https:" ? https : http;
  const originPrefix = base.protocol + "//" + base.hostname + (defaultPort ? "" : ":" + base.port);
  let settled = false;
  const upReq = mod.request({ protocol: base.protocol, hostname: base.hostname, port: base.port, method: req.method, path: targetPath, headers, timeout: 30000 }, upRes => {
    const outHeaders = {};
    for (const [k, v] of Object.entries(upRes.headers)) {
      const lk = k.toLowerCase();
      if (["connection", "keep-alive", "transfer-encoding", "content-length"].includes(lk)) continue;
      outHeaders[k] = v;
    }
    let loc = upRes.headers["location"];
    if (typeof loc === "string") {
      if (loc.startsWith(originPrefix)) loc = "/p/" + pname + loc.slice(originPrefix.length);
      else if (loc.startsWith("/")) loc = "/p/" + pname + loc;
      outHeaders["location"] = loc;
    }
    outHeaders["cache-control"] = "no-store";
    res.writeHead(upRes.statusCode || 502, outHeaders);
    upRes.pipe(res);
  });
  upReq.on("timeout", () => { upReq.destroy(new Error("upstream timeout")); });
  upReq.on("error", e => {
    if (settled) return; settled = true;
    if (!res.headersSent) send(res, 502, JSON.stringify({ error: "tool upstream error: " + (e && e.message || e), name: pname, target: targetPath }));
    else { try { res.end(); } catch {} }
  });
  req.on("aborted", () => { try { upReq.destroy(); } catch {} });
  req.pipe(upReq);
}

// ---------- request router ----------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://127.0.0.1");
    const method = req.method || "GET";
    let p = url.pathname;
    const origin = requestOrigin(req);
    const cards = () => rt.loadCards();

    // Optional control auth (off unless HARMONY_CONTROL_TOKEN is set). /api/health stays open for probes;
    // /api/llm-hub/ask authenticates cards with their own per-card hub token instead.
    const CONTROL_LOGIN_HTML = "<!doctype html>\n<html lang=\"zh\"><head><meta charset=\"utf-8\"><title>Harmony 控制面板</title>\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<style>\nbody{font-family:system-ui,-apple-system,\"Segoe UI\",sans-serif;background:#0b0f16;color:#e6edf3;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}\nform{background:#161b22;padding:28px 32px;border-radius:12px;border:1px solid #30363d;max-width:420px}\ninput{font-size:16px;padding:8px 10px;border-radius:6px;border:1px solid #30363d;background:#0d1117;color:#e6edf3;width:220px}\nbutton{margin-left:8px;font-size:16px;padding:8px 14px;border-radius:6px;border:0;background:#238636;color:#fff;cursor:pointer}\np{color:#8b949e;font-size:13px;line-height:1.6;margin:14px 0 0}\ncode{background:#0d1117;padding:1px 5px;border-radius:4px}\n</style></head>\n<body><form method=\"get\" onsubmit=\"var v=document.getElementById('t').value.trim();if(v){location.href='?token='+encodeURIComponent(v);}return false;\">\n<div style=\"font-size:18px;font-weight:600;margin-bottom:14px\">Harmony 控制面板需要 Token</div>\n<input id=\"t\" type=\"password\" placeholder=\"token\" autofocus><button type=\"submit\">进入</button>\n<p>首次访问：在地址后加 <code>?token=&lt;token&gt;</code>，通过后会记住 30 天。<br>\n接口调用：请求头 <code>X-Control-Token: &lt;token&gt;</code> 或 <code>Authorization: Bearer &lt;token&gt;</code>。</p>\n</form></body></html>";
    if (CONTROL_TOKEN && p !== "/api/health" && p !== "/api/llm-hub/ask" && p !== "/v1/messages") {
      const given = readControlToken(req, url);
      if (given !== CONTROL_TOKEN) {
        if (given && authFailureLimited(req)) {
          res.setHeader("Retry-After", "1");
          return send(res, 429, JSON.stringify({ error: "rate_limited", retry_after: 1 }));
        }
        // harness 对齐（2026-12-20）：浏览器给登录页，API 才给 JSON hint
        const wantsHtml = String(req.headers["accept"] || "").includes("text/html");
        if (wantsHtml) return send(res, 401, CONTROL_LOGIN_HTML, "text/html; charset=utf-8");
        return send(res, 401, JSON.stringify({ error: "unauthorized", hint: "加 ?token=<token>，或请求头 X-Control-Token / Authorization: Bearer" }));
      }
      if (url.searchParams.get("token") || req.headers["x-control-token"] || req.headers["authorization"]) res.setHeader("set-cookie", authCookieHeader());
    }

    // 统一权重接口别名：/api/on、/api/off、/api/status（target 走 query/body）
    if (p === "/api/on") p = "/api/llm/load";
    else if (p === "/api/off") p = "/api/llm/unload";
    else if (p === "/api/status") p = "/api/llm/target-status";

    // 19081-style tool proxy: /p/<name>/... -> same-origin reverse proxy to the tool/card (strips the /p/<name> prefix).
    // Target: http://127.0.0.1:<tool.host_port || tool.port> first; external http(s) tool.url only when no local port.
    const pMatch = p.match(/^\/p\/([^/]+)(\/.*)?$/);
    if (pMatch) {
      const pname = decodeURIComponent(pMatch[1]);
      if (pMatch[2] === undefined) {
        res.writeHead(302, { location: "/p/" + encodeURIComponent(pname) + "/" + (url.search || ""), "cache-control": "no-store" }); res.end(); return;
      }
      return proxyToolRequest(req, res, pname, pMatch[2] || "/", url);
    }

    // UI + static assets
    if (method === "GET" && (p === "/" || p === "/hub/v1/ui")) {
      if (await serveUiStatic(req, res, url)) return;
      return send(res, 200, hubPage(cards(), req), "text/html; charset=utf-8");
    }
    if (method === "GET" && !p.startsWith("/api/") && !p.startsWith("/hub/v1/")) {
      if (await serveUiStatic(req, res, url)) return;
      return send(res, 404, JSON.stringify({ error: "not found" }));
    }

    // ---------- public API: exact routes ----------
    if (method === "GET" && p === "/api/health") {
      const allCards = Object.values(cards()); const ds = rt.loadDiscoveryState();
      return send(res, 200, JSON.stringify({ ok: true, name: "harmony-hub", version: "v2.1", time: rt.nowIso(), llmProfile: currentLlmProfile(), docker: await rt.dockerAvailable(), cards: allCards.length, native: allCards.filter(c => c.runtime === "native").length, discovered: allCards.filter(c => c.discovered).length, lastScanAt: ds.lastScanAt }));
    }
    if (method === "GET" && p === "/api/agent-types") return send(res, 200, JSON.stringify({ items: AGENT_TYPES }));
    // ---------- discovery adapter API (agent-created background containers / port scan) ----------
    if (p === "/api/discovery" && method === "GET") {
      const ds = rt.loadDiscoveryState();
      const all = Object.values(cards());
      return send(res, 200, JSON.stringify({ ok: true, rules: rt.discoveryRules(), lastScanAt: ds.lastScanAt, lastResult: ds.lastResult, ignored: ds.ignored || {}, discovered: all.filter(c => c.discovered).map(c => ({ name: c.name, port: c.port, discovery: c.discovery, image: c.image || null, type: c.type })) }));
    }
    if (p === "/api/discovery/scan" && method === "POST") {
      const body = await readJsonBody(req);
      const r = await rt.discoverCards({ clearIgnore: body.clearIgnore === true || body.rediscover === true, reason: "api" });
      frpc.schedule("discovery:api");
      return send(res, 200, JSON.stringify({ ok: true, ...r }));
    }
    if (p === "/api/discovery/ignored" && method === "DELETE") {
      rt.clearIgnored();
      return send(res, 200, JSON.stringify({ ok: true, cleared: true }));
    }
    if (method === "GET" && p === "/api/agents") {
      const tail = clampInt(url.searchParams.get("tail"), 200, 1, 1000);
      // Harness order: ascending host port (new cards 19081+, legacy cards 18182-18188 first).
      const list = Object.values(cards()).sort((a, b) => (Number(a.port) - Number(b.port)) || String(a.name).localeCompare(String(b.name)));
      const items = await Promise.all(list.map(c => buildAgentItem(c, tail, origin)));
      return send(res, 200, JSON.stringify({ generated_at: rt.nowIso(), items }));
    }
    if (method === "POST" && p === "/api/agents") {
      const body = await readJsonBody(req);
      const r = await createCard(body);
      const item = await buildAgentItem(r.card, 20, origin);
      return send(res, 201, JSON.stringify({ ok: true, container_name: r.card.name, name: r.card.name, requested_name: r.requested_name || null, agent_type: r.card.type, runtime: r.card.runtime, image: r.card.image, command: r.card.command, discovered: false, llmHub: r.card.llmHub, llmProfile: r.card.llmHub ? r.card.llmProfile : null, host_port: r.card.port, port: r.card.port, status: r.status, health: r.health, url: cardUrl(origin, r.card.name), workspace: r.card.workspace, cpu_cores: r.card.cpu_cores, createdAt: r.card.createdAt, item, warning: r.health === "healthy" ? null : "card is running but GET /health did not return 200 yet" }));
    }
    if (method === "POST" && p === "/api/agents/restart") {
      const out = []; const errs = [];
      for (const c of Object.values(cards())) { try { const r = await restartAgent(c.name); out.push({ name: c.name, status: r.status.status, health: r.status.health }); } catch (e) { errs.push({ name: c.name, error: e.message }); } }
      return send(res, 200, JSON.stringify({ ok: errs.length === 0, restarted: out, errors: errs, restarted_at: rt.nowIso() }));
    }
    if (method === "POST" && p === "/api/agents/recreate") {
      const out = []; const errs = [];
      for (const c of Object.values(cards())) { try { const r = await recreateAgent(c.name, {}); out.push({ name: c.name, status: r.status.status, health: r.status.health }); } catch (e) { errs.push({ name: c.name, error: e.message }); } }
      return send(res, 200, JSON.stringify({ ok: errs.length === 0, recreated: out, errors: errs, recreated_at: rt.nowIso() }));
    }
    if (method === "GET" && p === "/api/llm-gateway/profiles") {
      const current = currentLlmProfile();
      return send(res, 200, JSON.stringify({ current, items: Object.entries(LLM_PROFILES).map(([name, pr]) => ({ name, label: pr.label || name, model: pr.model, base_url: pr.base_url, active: name === current, has_key: true })) }));
    }
    if (p === "/api/llm-gateway/profile") {
      if (method === "GET") { const current = currentLlmProfile(); return send(res, 200, JSON.stringify({ ok: true, current, profile: current, model: LLM_PROFILES[current].model, base_url: LLM_PROFILES[current].base_url })); }
      if (method === "POST") {
        const body = await readJsonBody(req);
        const name = String(body.profile || body.name || "").trim();
        if (!LLM_PROFILES[name]) return send(res, 400, JSON.stringify({ error: "unknown profile: " + name + " (available: " + Object.keys(LLM_PROFILES).join(", ") + ")" }));
        setLlmProfile(name);
        return send(res, 200, JSON.stringify({ ok: true, profile: name, current: name, model: LLM_PROFILES[name].model, base_url: LLM_PROFILES[name].base_url }));
      }
    }
    if (method === "GET" && p === "/api/llm/models") {
      const activeT = readActiveTarget();
      let cards = []; try { cards = Object.values(rt.loadCards()); } catch {}
      const cardItems = cards.map(c => ({
        id: "card:" + c.name, label: c.name, backend: "card", kind: "card", container: c.name,
        port: c.port, model: llmCardModel(c.name) || null, weightModel: llmCardModel(c.name) || null,
        active: activeT === "card:" + c.name || (!activeT && !!llmCardModel(c.name) && llmCardModel(c.name) === llmModelKey),
        cardState: c.state || null, runtime: c.runtime || null, loadStats: llmLoadStatsSummary(c.name)
      })).sort((a, b) => Number(a.port) - Number(b.port));
      return send(res, 200, JSON.stringify({ ok: true, current: llmModelKey, profile: "harmony-llm", items: cardItems, keepalive: llmKeepaliveSummary() }));
    }
    if (method === "GET" && p === "/api/llm/target-status") {
      try {
        const qs = new URL(req.url, "http://localhost").searchParams;
        const raw = String(qs.get("target") || "").trim();
        const name = raw.startsWith("card:") ? raw.slice(5) : raw;
        const key = HARMONY_LLM_MODELS[name] ? name : (llmCardModel(name) || "");
        if (key) {
          const d = HARMONY_LLM_MODELS[key]; const engine = d.engine || "llama";
          let state = "down", loaded = false, detail = null;
          if (engine === "llama") {
            const lp = await llamaProbe();
            const cs = await containerState("harmony-llama");
            if (lp && lp.status === "ready") { state = lp.busy ? (lp.phase || "generating") : "idle"; loaded = true; detail = lp; }
            else if (lp && lp.status === "loading") { state = "loading"; loaded = false; detail = lp; }
            else if (cs === "running") { state = "unloaded"; detail = { container: cs }; }
            else { state = "down"; detail = { container: cs }; }
          } else {
            try {
              const mr = await fetch("http://host.docker.internal:27845/metrics", { headers: { authorization: "Bearer " + (process.env.HARMONY_ENGINE_KEY || "CHANGE_ME") }, signal: AbortSignal.timeout(2500) });
              if (mr.ok) { const m = await mr.json(); const live = m.live || {}; state = live.state || "idle"; loaded = state !== "unloaded"; detail = { live }; }
              else state = "down";
            } catch { state = "down"; }
          }
          return send(res, 200, JSON.stringify({ ok: true, target: raw, model: key, engine, state, loaded, active: key === llmModelKey, ttlSec: llmIdleState.ttlSec, idleSec: Math.round((Date.now() - llmIdleState.lastActivity) / 1000), detail }));
        }
        if (name === "20081-oes" || name === "20082-helloworld-flask") {
          return send(res, 200, JSON.stringify({ ok: true, target: raw, model: name, engine: "fake", state: "idle", loaded: true, ready: true, fake: true, active: false, ttlSec: llmIdleState.ttlSec, idleSec: Math.round((Date.now() - llmIdleState.lastActivity) / 1000) }));
        }
        let cards = {}; try { cards = rt.loadCards(); } catch {}
        const card = cards[name];
        if (card) {
          const base = "http://host.docker.internal:" + Number(card.port || 0);
          let lastErr = "";
          for (const pathname of ["/api/weights/status", "/api/status", "/api/offload-status", "/api/idle-offload-status"]) {
            try {
              const r = await fetch(base + pathname, { signal: AbortSignal.timeout(5000) });
              if (r.status === 404 || r.status === 405) continue;
              let body = null; try { body = await r.json(); } catch {}
              if (!r.ok) { lastErr = "HTTP " + r.status; continue; }
              let st = body && body.state ? body.state : (body && body.offloaded ? "unloaded" : (body && (body.ready || body.models_loaded) ? "idle" : "down"));
              const loaded = body && body.ready != null ? !!body.ready : !!(body && (body.loaded || body.models_loaded) && !(body && body.offloaded));
              return send(res, 200, JSON.stringify({ ok: true, target: raw, card: name, kind: "card", supported: true, state: st, loaded, ready: loaded, card_status: body }));
            } catch (e) { lastErr = String((e && e.message) || e); }
          }
          return send(res, 200, JSON.stringify({ ok: true, target: raw, card: name, kind: "card", supported: true, state: "down", loaded: false, ready: false, error: lastErr || "no card status endpoint" }));
        }
        return send(res, 404, JSON.stringify({ ok: false, error: "unknown target: " + raw }));
      } catch (e) { return send(res, 502, JSON.stringify({ ok: false, error: String((e && e.message) || e) })); }
    }
    if (method === "GET" && p === "/api/llm/keepalive") {
      return send(res, 200, JSON.stringify({ ok: true, keepalive: llmKeepaliveSummary(), records: llmKeepalive.records }));
    }
    if (method === "GET" && p === "/api/llm/switch-state") {
      return send(res, 200, JSON.stringify({ ok: true, state: llmSwitchState }));
    }
    if (method === "POST" && p === "/api/llm/model") {
      const body = await readJsonBody(req);
      const requestedTarget = String(body.model || body.id || "").trim();
      // 2026-12-29: 切换容器卡片 = docker start 新卡 + load 权重 + ready 绿灯 + 其他 docker 卡片 stop。
      if (requestedTarget.startsWith("card:")) {
        const cardName = requestedTarget.slice(5);
        const allCards = rt.loadCards();
        if (!allCards[cardName]) return send(res, 404, JSON.stringify({ ok: false, error: "unknown card: " + cardName }));
        const sw = await llmSwitchToCard(cardName);
        return send(res, 202, JSON.stringify({ ok: true, target: requestedTarget, card: cardName, model: llmCardModel(cardName), profile: "harmony-llm", switching: true, state: sw && sw.phase }));
      }
      const k = requestedTarget;
      if (!HARMONY_LLM_MODELS[k]) return send(res, 400, JSON.stringify({ error: "unknown model: " + k }));
      selectLlmModel(k);
      setActiveTarget("model:" + k);
      try { await llmUnloadOtherWeights(harmonyModel().engine || "llama", null); } catch {}
      return send(res, 200, JSON.stringify({ ok: true, model: k, profile: "harmony-llm", target: k }));
    }
    if (method === "GET" && p === "/api/llm/market") {
      const items = LLM_MARKET.map(it => { let downloaded = !!it.downloaded; try { if (!it.downloaded) downloaded = fs.existsSync(path.join(ROOT, "models", it.dir)) && fs.readdirSync(path.join(ROOT, "models", it.dir)).length > 0; } catch {} return { id: it.id, name: it.name, provider: it.provider, size: it.size, desc: it.desc, downloaded: downloaded }; });
      return send(res, 200, JSON.stringify({ ok: true, items: items }));
    }
    if (method === "POST" && p === "/api/llm/market/download") {
      const body = await readJsonBody(req);
      const it = LLM_MARKET.find(x => x.id === body.id);
      if (!it) return send(res, 400, JSON.stringify({ error: "unknown market item" }));
      if (!it.files || !it.files.length) return send(res, 400, JSON.stringify({ error: "no download files for " + it.id }));
      const dir = path.join(ROOT, "models", it.dir);
      try { fs.mkdirSync(dir, { recursive: true }); } catch {}
      for (const f of it.files) {
        const dest = path.join(dir, f.name);
        if (fs.existsSync(dest)) continue;
        const job = { name: it.id + "/" + f.name, url: f.url, dest: dest, state: "downloading", bytes: 0, total: 0, started: new Date().toISOString(), error: null };
        llmDownloads.set(job.name, job);
        (async () => {
          try {
            const r = await fetch(f.url, { redirect: "follow" });
            if (!r.ok) throw new Error("HTTP " + r.status);
            job.total = Number(r.headers.get("content-length") || 0);
            const stream = Readable.fromWeb(r.body);
            await new Promise((resolve, reject) => { const ws = fs.createWriteStream(dest); stream.on("data", c => { job.bytes += c.length; }); stream.pipe(ws); ws.on("finish", resolve); ws.on("error", reject); stream.on("error", reject); });
            job.state = "done"; job.bytes = job.total || job.bytes;
          } catch (e) { job.state = "error"; job.error = String((e && e.message) || e); try { fs.unlinkSync(dest); } catch {} }
        })();
      }
      return send(res, 200, JSON.stringify({ ok: true, id: it.id, dir: it.dir }));
    }
    if (method === "GET" && p === "/api/llm/idle-debug") {
      try {
        const lp = await llamaProbe();
        let tickRes = null;
        try { await llmIdleTick(); tickRes = "ok"; } catch (e) { tickRes = String((e && e.stack) || e); }
        return send(res, 200, JSON.stringify({ ok: true, ttlSec: llmIdleState.ttlSec, lastActivity: llmIdleState.lastActivity, idleSec: Math.round((Date.now() - llmIdleState.lastActivity) / 1000), lastLlamaTask: llmIdleState.lastLlamaTask, lp: lp, model: harmonyModel(), modelKey: llmModelKey, tickRes }));
      } catch (e) { return send(res, 500, JSON.stringify({ error: String((e && e.stack) || e) })); }
    }
    // Anthropic-compatible /v1/messages for Claude Code cards (2026-12-22): translate to harmony model (OpenAI-style).
    if (method === "POST" && p === "/v1/messages") {
      const auth = String(req.headers["x-api-key"] || req.headers["authorization"] || "").replace(/^Bearer\s+/i, "");
      if (CONTROL_TOKEN && auth && auth !== CONTROL_TOKEN) return send(res, 401, JSON.stringify({ error: "invalid key" }));
      const body = await readJsonBody(req);
      const msgs = (body.messages || []).map(m => ({ role: m.role, content: typeof m.content === "string" ? m.content : (m.content || []).filter(c => c.type === "text").map(c => c.text).join("\n") }));
      const sys = body.system ? (typeof body.system === "string" ? body.system : (body.system || []).map(x => x.text || "").join("\n")) : undefined;
      const stream = !!body.stream;
      const name = currentLlmProfile();
      const prof = LLM_PROFILES[name];
      const d = (name === "harmony-llm") ? harmonyModel() : prof;
      const _openai = d.base_url.replace(/\/$/, "").endsWith("/v1");
      const llmBody = { model: d.model, messages: sys ? [{ role: "system", content: sys }, ...msgs] : msgs, max_tokens: Number(body.max_tokens || 4096), stream: stream };
      const url = d.base_url.replace(/\/$/, "") + (_openai ? "/chat/completions" : "/v1/messages");
      const headers = _openai
        ? { "content-type": "application/json", authorization: "Bearer " + (d.api_key || "dummy") }
        : { "content-type": "application/json", "x-api-key": d.api_key || "dummy", "anthropic-version": "2023-06-01" };
      const resp = await fetch(url, { method: "POST", headers, body: JSON.stringify(llmBody), signal: AbortSignal.timeout(600000) });
      if (!resp.ok) { const t = await resp.text(); return send(res, resp.status, JSON.stringify({ type: "error", error: { type: "api_error", message: t.slice(0, 400) } })); }
      const mid = "msg_" + Date.now().toString(36);
      if (!stream) {
        const j = await resp.json();
        const txt = j.choices && j.choices[0] && j.choices[0].message ? String(j.choices[0].message.content || "") : (Array.isArray(j.content) ? j.content.filter(c => c.type === "text").map(c => c.text).join("") : "");
        return send(res, 200, JSON.stringify({ id: mid, type: "message", role: "assistant", model: d.model, content: [{ type: "text", text: txt }], stop_reason: "end_turn", usage: { input_tokens: (j.usage && j.usage.prompt_tokens) || 0, output_tokens: (j.usage && j.usage.completion_tokens) || 0 } }));
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      const ev = (name, obj) => { res.write("event: " + name + "\n"); res.write("data: " + JSON.stringify(obj) + "\n\n"); };
      ev("message_start", { type: "message_start", message: { id: mid, type: "message", role: "assistant", model: d.model, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } });
      const rs = resp.body;
      let buf = ""; let outTok = 0; let thOpen = false; let txOpen = false; let textIdx = 0;
      for await (const chunk of rs) {
        buf += new TextDecoder().decode(chunk);
        const parts = buf.split("\n"); buf = parts.pop();
        for (const pe of parts) {
          const dl = pe.startsWith("data: ") ? pe.slice(6).trim() : "";
          if (!dl || dl === "[DONE]") continue;
          try { const cj = JSON.parse(dl); const ch = cj.choices && cj.choices[0];
            if (ch && ch.delta && ch.delta.reasoning_content) { if (!thOpen) { thOpen = true; ev("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }); } ev("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: ch.delta.reasoning_content } }); }
            if (ch && ch.delta && ch.delta.content) { if (thOpen && !txOpen) { ev("content_block_stop", { type: "content_block_stop", index: 0 }); textIdx = 1; } if (!txOpen) { txOpen = true; ev("content_block_start", { type: "content_block_start", index: textIdx, content_block: { type: "text", text: "" } }); } ev("content_block_delta", { type: "content_block_delta", index: textIdx, delta: { type: "text_delta", text: ch.delta.content } }); outTok++; }
          } catch {}
        }
      }
      if (txOpen) ev("content_block_stop", { type: "content_block_stop", index: textIdx });
      ev("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: outTok } });
      ev("message_stop", { type: "message_stop" });
      res.end();
      return;
    }
    if (method === "GET" && p === "/api/llm/dashboard") {
      try {
        if (activeEngine() === "llama") {
          const lp = await llmDownPayload(null);
          const lm = await llamaMetricsInfo();
          if (lm) Object.assign(lp, lm);
          const hm = hostMemoryInfo();
          if (lp.ram_used == null) { lp.ram_used = hm.ram_used; lp.ram_total = hm.ram_total; }
          return send(res, 200, JSON.stringify(lp));
        }
        const r = await llmLocalFetch("/metrics");
        if (!r.ok) return send(res, 200, JSON.stringify(await llmDownPayload("strata /metrics HTTP " + r.status)));
        const m = await r.json();
        const hw = m.hardware || {}; const live = m.live || {}; const eng = m.engine || {};
        const hm = hostMemoryInfo();
        let gp = hw.gpu_power;
        if (gp == null) { const gf = await llmGpuFallback(); gp = gf.gpu_power != null ? gf.gpu_power : null; }
        const last = (Array.isArray(m.requests) && m.requests.length) ? m.requests[m.requests.length - 1] : null;
        return send(res, 200, JSON.stringify({
          ok: true, time: m.time, engine: activeEngine(), model: eng.model || "", state: live.state || "", loaded: live.state !== "unloaded",
          gpu_temp: hw.gpu_temp, gpu_util: hw.gpu_util, gpu_power: gp,
          gpu_mem_used: hw.gpu_mem_used, gpu_mem_total: hw.gpu_mem_total,
          ram_used: hw.ram_used != null ? hw.ram_used : hm.ram_used, ram_total: hw.ram_total != null ? hw.ram_total : hm.ram_total,
          tok_s: (live.state === "generating" && live.tok_s != null) ? live.tok_s : (hw.tok_s || 0),
          tok_s_mean: hw.tok_s_mean || 0, prefill_tok_s_mean: hw.prefill_tok_s_mean || 0,
          last: last ? { time: last.time, output_tokens: last.output_tokens, duration_s: last.duration_s, decode_tok_s: last.decode_tok_s, prompt_tokens: last.prompt_tokens } : null,
          vram_free_mib: eng.vram_free_mib, totals: m.totals || null,
          gpu_name: (m.hardware_static && m.hardware_static.gpu_name) || null,
          ttlSec: llmIdleState.ttlSec, idleSec: Math.round((Date.now() - llmIdleState.lastActivity) / 1000)
        }));
      } catch (e) { return send(res, 200, JSON.stringify(await llmDownPayload(String((e && e.message) || e)))); }
    }
    if (method === "POST" && (p === "/api/llm/unload" || p === "/api/llm/load")) {
      const action = p.endsWith("/unload") ? "unload" : "load";
      try {
        const ctlBody = await readJsonBody(req);
        const qsTarget = new URL(req.url, "http://localhost").searchParams.get("target") || "";
        const rawTarget = String(ctlBody.target || ctlBody.card || ctlBody.model || qsTarget || "").trim();
        const targetName = rawTarget.startsWith("card:") ? rawTarget.slice(5) : rawTarget;
        if (targetName) {
          const targetCards = rt.loadCards();
          if (action === "load" && targetCards[targetName]) {
            const sw = await llmSwitchToCard(targetName);
            return send(res, 202, JSON.stringify({ ok: true, action, target: "card:" + targetName, card: targetName, switching: true, state: sw && sw.phase }));
          }
          if (targetCards[targetName]) {
            if (targetName === "20081-oes" || targetName === "20082-helloworld-flask") {
              setActiveTarget("card:" + targetName);
              return send(res, 200, JSON.stringify({ ok: true, target: rawTarget, card: targetName, action, fake: true, ready: true, weights: action === "load" ? "loaded" : "unloaded" }));
            }
            const mapped = llmCardModel(targetName);
            if (!mapped) {
              setActiveTarget("card:" + targetName);
              const cr = await llmCardWeightAction(targetCards[targetName], action);
              return send(res, cr.ok ? 200 : 502, JSON.stringify(cr));
            }
            selectLlmModel(mapped);
            setActiveTarget("card:" + targetName);
          } else if (HARMONY_LLM_MODELS[targetName]) {
            selectLlmModel(targetName);
            setActiveTarget("model:" + targetName);
          } else {
            return send(res, 400, JSON.stringify({ ok: false, error: "unknown target: " + rawTarget }));
          }
        }
        const d = harmonyModel();
        if (!rawTarget) setActiveTarget("model:" + llmModelKey);
        llmIdleState.lastActivity = Date.now();
        const engine = d.engine || "llama";
        if (action === "load") {
          llmClearIntentionalUnload();
          try { await llmUnloadOtherWeights(engine, null); } catch (e) { console.error("[llm-single-active] ERR", e && e.message || e); }
        }
        const cs = await ensureEngineContainer(engine);
        if (!cs) return send(res, 502, JSON.stringify({ ok: false, action: action, error: "engine container create failed: " + engine }));
        if (action === "unload") {
          llmMarkIntentionalUnload(llmModelKey, "manual-unload");
          if (engine === "llama") {
            const r = await rt.sh(rt.DOCKER_BIN, ["exec", HARMONY_LLM_ENGINES.llama.container, "sh", "-c", "pkill -TERM -x llama-server || pkill -TERM -f /app/llama-server || true"], { timeout: 20000 });
            try { fs.unlinkSync(LLM_RUNNING_FILE); } catch {}
            try { await llmDropPagecache(harmonyModel()); } catch {}
            return send(res, 200, JSON.stringify({ ok: true, action: action, engine: engine, weights: "unloaded", container_stays_up: true }));
          }
          const u = await llmLocalFetch("/unload", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => null);
          try { fs.unlinkSync(LLM_RUNNING_FILE); } catch {}
          return send(res, 200, JSON.stringify({ ok: !!u && u.ok, action: action, engine: engine, weights: "unloaded", container_stays_up: true }));
        }
        // engine switch: unload VRAM of the other engine (only one active)
        const cur = activeEngine();
        if (cur !== engine) {
          if (cur === "llama") await rt.sh(rt.DOCKER_BIN, ["exec", HARMONY_LLM_ENGINES.llama.container, "sh", "-c", "pkill -TERM -x llama-server || true"], { timeout: 20000 });
          else {
            const h = await fetch("http://host.docker.internal:27845/health", { headers: { authorization: "Bearer " + (process.env.HARMONY_ENGINE_KEY || "CHANGE_ME") }, signal: AbortSignal.timeout(2500) }).catch(() => null);
            if (h && h.ok) await llmLocalFetch("/unload", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => {});
          }
          setActiveEngine(engine);
        }
        if (cs === "exited" || cs === "created") await rt.sh(rt.DOCKER_BIN, ["start", HARMONY_LLM_ENGINES[engine].container], { timeout: 30000 });
        if (engine === "strata") {
          const h = await fetch("http://host.docker.internal:27845/health", { headers: { authorization: "Bearer " + (process.env.HARMONY_ENGINE_KEY || "CHANGE_ME") }, signal: AbortSignal.timeout(2500) }).catch(() => null);
          if (h && h.ok) await llmLocalFetch("/load", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => {});
          writeLlmRunning({ engine: engine, model: llmModelKey, startedAt: new Date().toISOString() });
          return send(res, 200, JSON.stringify({ ok: true, action: action, engine: engine, started: true }));
        }
        const h = await fetch("http://host.docker.internal:27843/health", { headers: { authorization: "Bearer " + (process.env.HARMONY_ENGINE_KEY || "CHANGE_ME") }, signal: AbortSignal.timeout(2500) }).catch(() => null);
        let running = null; try { running = JSON.parse(fs.readFileSync(LLM_RUNNING_FILE, "utf8")); } catch {}
        let switched = false;
        if (h && running && running.engine === "llama" && running.model !== llmModelKey) { await rt.sh(rt.DOCKER_BIN, ["exec", HARMONY_LLM_ENGINES.llama.container, "sh", "-c", "pkill -TERM -x llama-server || true"], { timeout: 20000 }); h = null; switched = true; }
        if (!h) {
          const r = await rt.sh(rt.DOCKER_BIN, ["exec", "-d", HARMONY_LLM_ENGINES.llama.container, "sh", "-c", llamaServerCmdFor(d) + " > /var/log/llama-server.log 2>&1"], { timeout: 15000 });
          writeLlmRunning({ engine: engine, model: llmModelKey, startedAt: new Date().toISOString() });
          return send(res, r.ok ? 200 : 502, JSON.stringify({ ok: r.ok, action: action, engine: engine, started: r.ok, switched: switched }));
        }
        return send(res, 200, JSON.stringify({ ok: true, action: action, engine: engine, already_running: true }));
      } catch (e) { return send(res, 502, JSON.stringify({ ok: false, error: String((e && e.message) || e) })); }
    }
    if (p === "/api/llm/config") {
      if (method === "GET") return send(res, 200, JSON.stringify({ ok: true, ttlSec: llmIdleState.ttlSec, frpcPort: 20001, localPort: 27845, endpoint: HARMONY_LLM_LOCAL, model: "qwen4-35b-a3b-balanced", modelKey: llmModelKey, harmonyModel: harmonyModel() }));
      if (method === "POST") {
        const body = await readJsonBody(req);
        const v = Number(body.ttlSec != null ? body.ttlSec : body.ttl);
        if (!Number.isFinite(v) || v < 0 || v > 86400) return send(res, 400, JSON.stringify({ error: "ttlSec must be 0..86400" }));
        llmIdleState.ttlSec = Math.round(v); llmIdleState.lastActivity = Date.now(); saveLlmTtl();
        return send(res, 200, JSON.stringify({ ok: true, ttlSec: llmIdleState.ttlSec }));
      }
    }
    if (method === "GET" && p === "/api/llm/downloads") return send(res, 200, JSON.stringify({ ok: true, items: Array.from(llmDownloads.values()) }));
    if (method === "POST" && p === "/api/llm/download") {
      const body = await readJsonBody(req);
      const url = String(body.url || "").trim();
      let name = String(body.name || "").trim() || (url.split("/").pop() || "").split("?")[0];
      if (!/^https?:\/\//.test(url)) return send(res, 400, JSON.stringify({ error: "url must be http(s)" }));
      if (!/^[A-Za-z0-9._-]+$/.test(name)) return send(res, 400, JSON.stringify({ error: "bad file name" }));
      const dest = path.join(ROOT, "models", name);
      if (fs.existsSync(dest)) return send(res, 409, JSON.stringify({ error: "file exists: " + name }));
      const job = { name: name, url: url, dest: dest, state: "downloading", bytes: 0, total: 0, started: new Date().toISOString(), error: null };
      llmDownloads.set(name, job);
      (async () => {
        try {
          const r = await fetch(url, { redirect: "follow" });
          if (!r.ok) throw new Error("HTTP " + r.status);
          job.total = Number(r.headers.get("content-length") || 0);
          const stream = Readable.fromWeb(r.body);
          await new Promise((resolve, reject) => { const ws = fs.createWriteStream(dest); stream.on("data", c => { job.bytes += c.length; }); stream.pipe(ws); ws.on("finish", resolve); ws.on("error", reject); stream.on("error", reject); });
          job.state = "done"; job.bytes = job.total || job.bytes;
        } catch (e) { job.state = "error"; job.error = String((e && e.message) || e); try { fs.unlinkSync(dest); } catch {} }
      })();
      return send(res, 200, JSON.stringify({ ok: true, job: job }));
    }
    if (method === "GET" && p === "/api/config/profiles") {
      const current = currentLlmProfile();
      return send(res, 200, JSON.stringify({ profiles: Object.keys(LLM_PROFILES), active: current, items: Object.entries(LLM_PROFILES).map(([name, pr]) => ({ name, label: pr.label || name, model: pr.model, base_url: pr.base_url, active: name === current, has_key: true })) }));
    }
    if (p === "/api/thinking-level") {
      if (method === "GET") { const info = rt.thinkingInfo(); return send(res, 200, JSON.stringify({ ...info, pending: await thinkingPending(info.level), note: "已保存到配置；重启卡片后生效" })); }
      if (method === "PUT") {
        const body = await readJsonBody(req);
        const level = String(body.level || "").trim();
        if (!rt.setThinking(level)) return send(res, 400, JSON.stringify({ error: "invalid level: " + level + " (available: " + rt.THINKING_LEVELS.join(", ") + ")" }));
        const info = rt.thinkingInfo();
        return send(res, 200, JSON.stringify({ ok: true, ...info, pending: await thinkingPending(level), note: "已保存到配置；重启卡片后生效" }));
      }
    }
    if (method === "POST" && p === "/api/claude-ask") {
      const body = await readJsonBody(req);
      const r = await claudeAsk(body);
      return send(res, 200, JSON.stringify(r));
    }
    if (method === "POST" && p === "/api/llm-hub/ask") {
      const body = await readJsonBody(req);
      return send(res, 200, JSON.stringify(await llmHubAsk(req, body)));
    }
    if (p === "/api/tools") {
      if (method === "GET") return send(res, 200, JSON.stringify({ items: Object.values(rt.loadTools()) }));
      if (method === "POST") {
        // Harness 19081 hub API: full record ({name, display_name, description, doc_md, port}) or simplified
        // record ({container_name, host_port, agent_type, description}). Harmony also fills url/port for known cards.
        const body = await readJsonBody(req);
        const toolName = String(body.name || body.tool_name || body.container_name || "").trim();
        if (!/^[a-zA-Z0-9._-]{1,64}$/.test(toolName)) return send(res, 400, JSON.stringify({ error: "valid name/tool_name/container_name is required" }));
        const tools = rt.loadTools(); const prev = tools[toolName] || {};
        const cardsMap = cards();
        const cname = String(body.container_name || (cardsMap[toolName] ? toolName : "") || "").trim();
        const c = cname ? cardsMap[cname] : null;
        const portVal = body.port != null ? Number(body.port) : (body.host_port != null ? Number(body.host_port) : (c ? c.port : prev.port));
        const rec = {
          ...prev, ...body,
          tool_name: toolName, name: toolName,
          display_name: body.display_name || prev.display_name || (c ? c.name : toolName),
          description: body.description || prev.description || ("Harmony tool " + toolName),
          port: portVal != null && Number.isFinite(portVal) ? portVal : prev.port,
          host_port: body.host_port != null ? Number(body.host_port) : (prev.host_port != null ? prev.host_port : portVal),
          container_name: cname || prev.container_name || (c ? c.name : undefined),
          agent_type: body.agent_type || prev.agent_type || (c ? c.type : undefined),
          runtime: body.runtime || prev.runtime || (c ? c.runtime : undefined),
          llmHub: body.llmHub !== undefined ? !!body.llmHub : (c ? c.llmHub : prev.llmHub),
          url: body.url || prev.url || (c ? cardUrl(origin, c.name) : ""),
          doc_md: body.doc_md || prev.doc_md || ("# " + toolName + "\n\nHarmony tool registered via /api/tools.\n\n- Entry: " + (body.url || prev.url || (c ? cardUrl(origin, c.name) : "(none)")) + "\n"),
          registered_at: rt.nowIso(),
        };
        tools[toolName] = rec; rt.saveTools(tools);
        return send(res, 200, JSON.stringify({ ok: true, tool_name: toolName, name: toolName, item: rec }));
      }
    }
    const mTool = p.match(/^\/api\/tools\/([^/]+)$/);
    if (mTool) {
      const tn = decodeURIComponent(mTool[1]);
      const tools = rt.loadTools();
      if (method === "GET") {
        if (!tools[tn]) return send(res, 404, JSON.stringify({ error: "not found" }));
        return send(res, 200, JSON.stringify(tools[tn]));
      }
      if (method === "DELETE") {
        if (!tools[tn]) return send(res, 404, JSON.stringify({ error: "not found" }));
        delete tools[tn]; rt.saveTools(tools);
        return send(res, 200, JSON.stringify({ ok: true, tool_name: tn, name: tn, removed: true }));
      }
    }

    // logs download has an extra path segment
    let m = p.match(/^\/api\/agents\/([^/]+)\/logs\/download$/);
    if (m && method === "GET") {
      const name = decodeURIComponent(m[1]);
      const c = cards()[name]; if (!c) return send(res, 404, JSON.stringify({ error: "card not found: " + name }));
      const data = Buffer.from(await rt.getLogsFull(c), "utf8");
      return send(res, 200, data, "text/plain; charset=utf-8", { "content-disposition": "attachment; filename=\"" + name + ".log\"" });
    }

    // agent-scoped routes
    m = p.match(/^\/api\/agents\/([^/]+)(?:\/([a-z-]+))?$/);
    if (m) {
      const name = decodeURIComponent(m[1]);
      const action = m[2] || "";
      const card = cards()[name];
      const needCard = () => { if (!card) { const e = createError("card not found: " + name, 404); throw e; } return card; };
      if (!action) {
        if (method === "DELETE") {
          const r = await deleteAgent(name);
          return send(res, 200, JSON.stringify({ ok: true, container_name: name, name, removed: r.removed, discovered: !!card.discovered, discovery: card.discovery || null, ignored: !!(card.discovered && card.discovery === "port"), workspace_kept: true, warning: r.warning, removed_at: rt.nowIso() }));
        }
        if (method === "GET") {
          const c = needCard();
          return send(res, 200, JSON.stringify({ item: await buildAgentItem(c, 200, origin) }));
        }
      }
      if (action === "logs" && method === "GET") {
        needCard();
        const tail = clampInt(url.searchParams.get("tail"), 200, 1, 1000);
        return send(res, 200, JSON.stringify({ container_name: name, logs: await rt.getLogs(card, tail) }));
      }
      if (action === "restart" && method === "POST") {
        needCard();
        const r = await restartAgent(name);
        return send(res, 200, JSON.stringify({ ok: true, container_name: name, name, restarted_at: rt.nowIso(), runtime: r.card.runtime, llmHub: r.card.llmHub, status: r.status.status, health: r.status.health, warning: r.status.health === "healthy" ? null : "card restarted but /health is not 200 yet" }));
      }
      if (action === "recreate" && method === "POST") {
        needCard();
        const body = await readJsonBody(req);
        const r = await recreateAgent(name, body);
        return send(res, 200, JSON.stringify({ ok: true, container_name: name, name, cpu_cores: r.card.cpu_cores, runtime: r.card.runtime, llmHub: r.card.llmHub, restarted_at: rt.nowIso(), status: r.status.status, health: r.status.health, warning: r.status.health === "healthy" ? null : "card recreated but /health is not 200 yet" }));
      }
      if (action === "switch-model" && method === "POST") {
        needCard();
        const body = await readJsonBody(req);
        const r = await switchModel(name, String(body.profile || body.model || "").trim());
        return send(res, 200, JSON.stringify({ ok: true, container_name: name, name, profile: r.card.llmProfile, model: LLM_PROFILES[r.card.llmProfile].model, llmHub: true, restarted: true, restarted_at: rt.nowIso(), status: r.status.status, health: r.status.health, warning: r.status.health === "healthy" ? null : "card restarted but /health is not 200 yet" }));
      }
      if (action === "llm-hub" && method === "POST") {
        needCard();
        const body = await readJsonBody(req);
        const value = body.llmHub !== undefined ? body.llmHub : (body.enabled !== undefined ? body.enabled : body.value);
        const r = await setLlmHub(name, value);
        const eff = r.card.llmHub ? (r.card.llmProfileExplicit ? r.card.llmProfile : currentLlmProfile()) : null;
        return send(res, 200, JSON.stringify({ ok: true, container_name: name, name, llmHub: r.card.llmHub, runtime: r.card.runtime, llmProfile: r.card.llmHub ? r.card.llmProfile : null, llmProfileEffective: eff, restarted: r.changed, effective: r.changed ? "immediate" : "unchanged", status: r.status.status, health: r.status.health, warning: r.changed && r.status.health !== "healthy" ? "llmHub applied but /health is not 200 yet" : null }));
      }
      if (action === "delete" && method === "POST") {
        needCard();
        const r = await deleteAgent(name);
        return send(res, 200, JSON.stringify({ ok: true, container_name: name, name, removed: r.removed, discovered: !!card.discovered, discovery: card.discovery || null, ignored: !!(card.discovered && card.discovery === "port"), workspace_kept: true, warning: r.warning, removed_at: rt.nowIso() }));
      }
      if (action === "reset-state" && method === "POST") {
        needCard();
        await setCardState(name, "idle");
        return send(res, 200, JSON.stringify({ ok: true, container_name: name, name, state: "idle" }));
      }
      if (action === "cleanup-context" && method === "POST") {
        needCard();
        const archived = rt.archiveFile(rt.chatLogFile(name));
        rt.clearChat(name);
        await setCardState(name, "idle");
        return send(res, 200, JSON.stringify({ ok: true, container_name: name, name, output: "已清空对话上下文" + (archived ? "（旧对话日志归档到 logs/archive/" + path.basename(archived) + "）" : ""), archived: archived ? path.basename(archived) : null }));
      }
      if (action === "send-message" && method === "POST") {
        needCard();
        const body = await readJsonBody(req);
        return send(res, 200, JSON.stringify(await sendMessage(name, body)));
      }
      if (action === "register") {
        needCard();
        const tools = rt.loadTools();
        if (method === "POST") {
          const rec = toolRecord(card, origin);
          tools[name] = rec; rt.saveTools(tools);
          return send(res, 200, JSON.stringify({ ok: true, container_name: name, tool_name: name, host_port: card.port, port: card.port, hub_api: origin.origin + "/api/tools", registered: true, registered_at: rec.registered_at, url: rec.url, note: "Harmony 由 hub 代卡片登记工具清单（任意镜像无需内置 Node/bash 即可注册）" }));
        }
        if (method === "DELETE") {
          const existed = !!tools[name]; if (existed) { delete tools[name]; rt.saveTools(tools); }
          return send(res, 200, JSON.stringify({ ok: true, container_name: name, tool_name: name, removed: existed }));
        }
      }
      if (action === "current-model" && method === "GET") {
        needCard();
        return send(res, 200, JSON.stringify({ ...currentModelInfo(card), container_name: name }));
      }
      if (action === "git-commits" && method === "GET") {
        needCard();
        const r = await rt.gitCommits(card);
        return send(res, 200, JSON.stringify(r));
      }
      if (action === "git-init" && method === "POST") {
        needCard();
        const r = await rt.gitInit(card);
        if (r.error) return send(res, 400, JSON.stringify({ error: r.error }));
        return send(res, 200, JSON.stringify({ ok: true, container_name: name, ...r }));
      }
      if (action === "git-reset" && method === "POST") {
        needCard();
        const body = await readJsonBody(req);
        const hash = String(body.commit_hash || "").trim();
        if (!hash) return send(res, 400, JSON.stringify({ error: "commit_hash is required" }));
        const r = await rt.withLock(async () => {
          const cur = rt.loadCards(); const c = cur[name]; if (!c) throw createError("card not found: " + name, 404);
          const gr = await rt.gitReset(c, hash, !!body.hard);
          if (gr.error) throw createError(gr.error, 400);
          const st = await rt.applyCard(c);
          c.updatedAt = rt.nowIso(); cur[name] = c; rt.saveCards(cur);
          return { gr, st };
        }, 240000);
        return send(res, 200, JSON.stringify({ ok: true, mode: r.gr.mode, container_name: name, commit_hash: hash, git_output: r.gr.git_output || "", new_container: name, runtime: card.runtime, status: r.st.status, health: r.st.health }));
      }
      if (action === "claudeagent") {
        needCard();
        if (method === "GET") return send(res, 200, JSON.stringify({ container_name: name, content: rt.readClaudeAgent(card), path: "claudeagent.md" }));
        if (method === "PUT") {
          const body = await readJsonBody(req);
          if (typeof body.content !== "string") return send(res, 400, JSON.stringify({ error: "content (string) is required" }));
          const bytes = rt.writeClaudeAgent(card, body.content);
          return send(res, 200, JSON.stringify({ ok: true, container_name: name, path: "claudeagent.md", bytes }));
        }
      }
      if (action === "ports") {
        needCard();
        if (method === "GET") return send(res, 200, JSON.stringify(portsState(card)));
        if (method === "POST") {
          const body = await readJsonBody(req);
          const r = await updatePorts(name, body.ports || []);
          return send(res, 200, JSON.stringify(r));
        }
      }
      if (action === "image") {
        needCard();
        if (method === "DELETE") { pendingImages.delete(name); return send(res, 200, JSON.stringify({ ok: true, container_name: name, cleared: true })); }
        if (method === "POST") {
          const body = await readJsonBody(req);
          const raw = String(body.img || "");
          const mm = raw.match(/^data:([^;]+);base64,(.*)$/s);
          if (!mm) return send(res, 400, JSON.stringify({ error: "img must be a base64 data URL (data:image/png;base64,...)" }));
          const buf = Buffer.from(mm[2], "base64");
          if (!buf.length) return send(res, 400, JSON.stringify({ error: "empty image" }));
          if (buf.length > 8 * 1024 * 1024) return send(res, 413, JSON.stringify({ error: "image too large (max 8MB)" }));
          const filename = (String(body.filename || ("image-" + Date.now() + ".png")).trim().replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80)) || "image.png";
          const dir = path.join(card.workspace, "uploads"); fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, filename), buf);
          pendingImages.set(name, filename);
          return send(res, 200, JSON.stringify({ ok: true, container_name: name, filename, bytes: buf.length, container_path: cardContainerPath(card, "uploads/" + filename), path: "uploads/" + filename }));
        }
      }
      if (action === "ssh-info" && method === "GET") {
        needCard();
        return send(res, 200, JSON.stringify({ container: name, container_name: name, runtime: card.runtime, host: "127.0.0.1", port: card.runtime === "docker" ? null : card.port, ssh_port: null, user: null, available: false, note: "Harmony 暂无 SSH 通道（hub-ssh/cardlet 未接入）；可使用 /api/agents/<name>/ssh-terminal 的 best-effort 控制台与日志。" }));
      }
      if (action === "ssh-terminal" && method === "GET") {
        needCard();
        return send(res, 200, sshTerminalHtml(card, origin), "text/html; charset=utf-8");
      }
      if (action === "exec" && method === "POST") {
        needCard();
        const body = await readJsonBody(req);
        const cmd = String(body.cmd || body.command || "").trim();
        if (!cmd) return send(res, 400, JSON.stringify({ error: "cmd is required" }));
        return send(res, 200, JSON.stringify(await rt.runExec(card, cmd)));
      }
    }

    // ---------- /hub/v1/* (legacy + topology API kept) ----------
    if (method === "GET" && p === "/hub/v1/cards") {
      const items = await Promise.all(Object.values(cards()).sort((a, b) => Number(a.port) - Number(b.port)).map(async c => { const st = await rt.cardStatus(c); const { runSpec, ...pub } = c; return { ...pub, status: st.status, health: st.health, host_port: c.port, url: cardUrl(origin, c.name), registered: rt.isRegistered(c.name) }; }));
      return send(res, 200, JSON.stringify({ generated_at: rt.nowIso(), cards: items }));
    }
    if (method === "POST" && p === "/hub/v1/cards") {
      const body = await readJsonBody(req);
      const r = await createCard(body);
      const { runSpec: _rs, ...pubCard } = r.card;
      return send(res, 201, JSON.stringify({ ok: true, card: { ...pubCard, status: r.status, health: r.health, host_port: r.card.port, url: cardUrl(origin, r.card.name) }, container_name: r.card.name, host_port: r.card.port, requested_name: r.requested_name || null }));
    }
    let hc = p.match(/^\/hub\/v1\/cards\/([^/]+)(?:\/([a-z-]+))?$/);
    if (hc) {
      const name = decodeURIComponent(hc[1]); const action = hc[2] || "";
      if (!action && method === "DELETE") { const r = await deleteAgent(name); return send(res, 200, JSON.stringify({ ok: true, card: name, removed: r.removed, workspace_kept: true, warning: r.warning })); }
      if (action === "llm-hub" && method === "POST") { const body = await readJsonBody(req); const r = await setLlmHub(name, body.llmHub !== undefined ? body.llmHub : body.enabled); const { runSpec: _rs2, ...pubCard2 } = r.card; return send(res, 200, JSON.stringify({ ok: true, card: { ...pubCard2, status: r.status.status, health: r.status.health, llmHub: r.card.llmHub }, llmHub: r.card.llmHub, restarted: r.changed })); }
      if (action === "logs" && method === "GET") { const c = cards()[name]; if (!c) return send(res, 404, JSON.stringify({ error: "card not found: " + name })); const tail = clampInt(url.searchParams.get("tail"), 200, 1, 1000); return send(res, 200, JSON.stringify({ container_name: name, logs: await rt.getLogs(c, tail) })); }
      if (action === "exec" && method === "POST") { const c = cards()[name]; if (!c) return send(res, 404, JSON.stringify({ error: "card not found: " + name })); const body = await readJsonBody(req); return send(res, 200, JSON.stringify(await rt.runExec(c, String(body.cmd || body.command || "").trim()))); }
    }
    let mfs = p.match(/^\/hub\/v1\/fs\/([^/]+)\/(.+)$/);
    if (mfs) {
      const cardName = decodeURIComponent(mfs[1]);
      const rel = decodeURIComponent(mfs[2]);
      const ws = path.resolve(WORKSPACES, cardName);
      const target = path.resolve(ws, rel);
      if (!target.startsWith(ws + path.sep)) return send(res, 400, JSON.stringify({ error: "bad path" }));
      if (method === "PUT" || method === "POST") {
        const body = await readBody(req);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, body);
        return send(res, 200, JSON.stringify({ written: target, bytes: body.length }));
      }
      if (method === "GET") {
        if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return send(res, 404, JSON.stringify({ error: "not found" }));
        return send(res, 200, fs.readFileSync(target), "text/plain; charset=utf-8");
      }
    }
    if (method === "GET" && p === "/hub/v1/llm/profiles") {
      const current = currentLlmProfile();
      return send(res, 200, JSON.stringify({ current, profiles: Object.entries(LLM_PROFILES).map(([name, pr]) => ({ name, label: pr.label, model: pr.model, base_url: pr.base_url, active: name === current })) }));
    }
    if (p === "/hub/v1/llm/profile") {
      if (method === "GET") return send(res, 200, JSON.stringify({ profile: currentLlmProfile() }));
      if (method === "POST") {
        const body = await readJsonBody(req);
        if (!setLlmProfile(String(body.profile || ""))) return send(res, 400, JSON.stringify({ error: "unknown profile" }));
        return send(res, 200, JSON.stringify({ ok: true, profile: currentLlmProfile(), current: currentLlmProfile(), model: LLM_PROFILES[currentLlmProfile()].model }));
      }
    }
    if (method === "POST" && p === "/hub/v1/llm/chat") {
      const body = await readJsonBody(req);
      const tok = readHubToken(req);
      if (tok && !rt.cardByToken(tok)) return send(res, 401, JSON.stringify({ error: "invalid hub token" }));
      const messages = Array.isArray(body.messages) && body.messages.length ? body.messages : (body.prompt ? [{ role: "user", content: String(body.prompt) }] : []);
      if (!messages.length) return send(res, 400, JSON.stringify({ error: "messages or prompt required" }));
      const out = await llmChat(body.profile, messages, Number(body.max_tokens || 512), body.system);
      if (!out.ok) return send(res, 502, JSON.stringify({ error: out.error || "llm request failed", profile: out.profile, detail: out.raw }));
      return send(res, 200, JSON.stringify({ profile: out.profile, model: out.model, text: out.text, raw: out.raw }));
    }
    if (method === "POST" && p === "/hub/v1/ask") {
      const body = await readJsonBody(req);
      const prompt = String(body.prompt || body.message || "").trim();
      if (!prompt) return send(res, 400, JSON.stringify({ error: "prompt required" }));
      const out = await llmChat(body.profile, [{ role: "user", content: prompt }], Number(body.max_tokens || 512), body.system);
      if (!out.ok) return send(res, 502, JSON.stringify({ error: out.error || "llm request failed", profile: out.profile, detail: out.raw }));
      return send(res, 200, JSON.stringify({ profile: out.profile, model: out.model, reply: out.text, raw: out.raw }));
    }
    if (method === "GET" && p === "/hub/v1/tools") return send(res, 200, JSON.stringify({ items: Object.values(rt.loadTools()) }));

    return send(res, 404, JSON.stringify({ error: "not found", path: p }));
  } catch (e) {
    const status = e && e.status ? e.status : 500;
    try {
      if (!res.headersSent) send(res, status, JSON.stringify({ error: String(e && e.message || e), ...(e && e.detail ? { detail: e.detail } : {}) }));
    } catch {}
  }
});
server.listen(PORT, process.env.HUB_BIND || "127.0.0.1", () => console.log("hub listening on", PORT, "llm profile", currentLlmProfile(), "discovery", rt.DISCOVERY_RANGES.map(r => r[0] + "-" + r[1]).join(",")));
frpc.schedule("startup");

// Periodic discovery of agent-created background containers / services (idempotent, lock-protected).
// Also triggered by ensure-cards.js every 60s; POST /api/discovery/scan forces an immediate scan.
function startDiscoveryLoop() {
  if (process.env.HARMONY_DISCOVERY_DISABLE === "1") return;
  const interval = Math.max(3000, Number(process.env.HARMONY_DISCOVERY_INTERVAL_MS || 15000));
  const run = async (reason) => {
    try {
      const r = await rt.discoverCards({ reason });
      frpc.schedule("discovery:" + reason);
      if (r.added.length || r.updated.length || r.removed.length) {
        console.log("[" + rt.tag() + "] discovery(" + reason + "): +[" + r.added.join(",") + "] ~[" + r.updated.join(",") + "] -[" + r.removed.join(",") + "]");
      }
    } catch (e) {
      const msg = String(e && e.message || e);
      if (!/busy|retry/i.test(msg)) console.error("[" + rt.tag() + "] discovery(" + reason + ") failed:", msg);
    }
  };
  setTimeout(() => run("startup"), 2500);
  const timer = setInterval(() => run("timer"), interval);
  if (timer.unref) timer.unref();
}
startDiscoveryLoop();
