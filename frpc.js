"use strict";
// Harmony frpc 规则管理（2026-12-31 frpc 拆分后）：
// harmony 只管自己的 frpc —— frpc-harmony.ini + 容器 harmony-frpc + 2xxxx 端口。
// hermit-claw 的 harness 端口（<20000）由 hermit-claw control/app.py 管理，这里绝不碰。
//
// 对账来源：state/cards.json 里所有卡片的宿主端口（主端口 + extraPorts）。
//  - 2xxxx 端口在配置里缺失 → 追加 [harness-<port>] 段
//  - 配置里存在但卡片已不存在的 [harness-2xxxx] 段 → 删除
//  - 配置有变化 → docker restart harmony-frpc，并用日志确认 start proxy success；失败回滚。
const fs = require("fs");
const path = require("path");
const rt = require("./cards.js");

const CONFIG_FILE = process.env.HARMONY_FRPC_CONFIG || path.join(rt.ROOT, "frp", "frpc-harmony.ini");
const CONTAINER = String(process.env.HARMONY_FRPC_CONTAINER == null ? "harmony-frpc" : process.env.HARMONY_FRPC_CONTAINER).trim();
const SECTION_RE = /^\[harness-(\d{2,5})\]$/;
const MANAGED_MIN = Number(process.env.HARMONY_FRPC_PORT_MIN || 20000);
const MANAGED_MAX = Number(process.env.HARMONY_FRPC_PORT_MAX || 29999);

function isManagedPort(port) {
  const p = Number(port);
  return Number.isInteger(p) && p >= MANAGED_MIN && p <= MANAGED_MAX;
}

function section(port) { return "[harness-" + Number(port) + "]"; }

function ruleLines(port) {
  const p = Number(port);
  return [section(p), "type = tcp", "local_ip = 0.0.0.0", "local_port = " + p, "remote_port = " + p];
}

function parseManaged(text) {
  const lines = text.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = SECTION_RE.exec(String(lines[i] || "").trim());
    if (!m) continue;
    const port = Number(m[1]);
    if (!isManagedPort(port)) continue;
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      if (String(lines[j] || "").trim().startsWith("[")) { end = j; break; }
    }
    out.push({ port, name: section(port), start: i, end });
  }
  return out;
}

// 当前卡片需要的 2xxxx 宿主端口（主端口 + extraPorts 的宿主机一侧）。
function desiredPorts() {
  const cards = rt.loadCards() || {};
  const ports = new Set();
  for (const card of Object.values(cards)) {
    if (!card) continue;
    if (isManagedPort(card.port)) ports.add(Number(card.port));
    for (const raw of (card.extraPorts || [])) {
      const parts = String(raw == null ? "" : raw).split(":");
      const hp = Number(parts[parts.length - 1]);
      if (isManagedPort(hp)) ports.add(hp);
    }
  }
  return ports;
}

function backupAndWrite(text) {
  const dir = path.dirname(CONFIG_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(CONFIG_FILE);
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const ts = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
      fs.copyFileSync(CONFIG_FILE, CONFIG_FILE + ".bak-" + ts);
      const olds = fs.readdirSync(dir).filter(f => f.startsWith(base + ".bak-")).sort();
      for (const old of olds.slice(0, Math.max(0, olds.length - 5))) {
        try { fs.unlinkSync(path.join(dir, old)); } catch {}
      }
    }
  } catch (e) {
    console.error("[frpc] WARNING: backup failed: " + (e && e.message || e));
  }
  const tmp = CONFIG_FILE + ".tmp-" + process.pid + "-" + Date.now();
  fs.writeFileSync(tmp, text, "utf8");
  fs.renameSync(tmp, CONFIG_FILE);
}

function buildText(original, desired) {
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const lines = original.split(/\r?\n/);
  const existing = parseManaged(original);
  const existingPorts = new Set(existing.map(s => s.port));
  const add = Array.from(desired).filter(p => !existingPorts.has(p)).sort((a, b) => a - b);
  const rem = existing.filter(s => !desired.has(s.port));
  if (!add.length && !rem.length) return { text: original, add, remove: rem.map(s => s.port) };
  for (const s of rem.slice().sort((a, b) => b.start - a.start)) {
    lines.splice(s.start, s.end - s.start);
  }
  if (add.length) {
    while (lines.length && !String(lines[lines.length - 1]).trim()) lines.pop();
    for (const p of add) lines.push("", ...ruleLines(p));
  }
  let text = lines.join(eol).replace(/(\r?\n)+$/, "") + eol;
  return { text, add, remove: rem.map(s => s.port) };
}

async function restartAndVerify(expectedPorts) {
  if (!CONTAINER || CONTAINER.toLowerCase() === "none") return { ok: true, skipped: true };
  const r = await rt.sh(rt.DOCKER_BIN, ["restart", CONTAINER], { timeout: 60000 });
  if (!r.ok) {
    return { ok: false, error: "docker restart " + CONTAINER + " failed: " + String(r.stderr || r.stdout || "").trim().slice(0, 300) };
  }
  if (!expectedPorts.length) {
    await rt.sleep(1200);
    return { ok: true };
  }
  const deadline = Date.now() + 30000;
  let last = "";
  let missing = expectedPorts.slice();
  while (Date.now() < deadline) {
    await rt.sleep(1000);
    const lr = await rt.sh(rt.DOCKER_BIN, ["exec", CONTAINER, "tail", "-n", "800", "/var/log/frpc.log"], { timeout: 15000 });
    last = (lr.stdout || "") + (lr.stderr || "");
    missing = expectedPorts.filter(p => !last.includes(section(p) + " start proxy success"));
    if (!missing.length) return { ok: true, logTail: last };
  }
  return { ok: false, error: "not confirmed: " + missing.join(","), logTail: last };
}

async function reconcile(reason) {
  const result = { ok: true, reason: reason || "manual", added: [], removed: [], failed: [], error: null };
  let original;
  try {
    original = fs.readFileSync(CONFIG_FILE, "utf8");
  } catch (e) {
    result.ok = false;
    result.error = "read " + CONFIG_FILE + " failed: " + (e && e.message || e);
    console.error("[frpc] " + result.error);
    return result;
  }
  const desired = desiredPorts();
  const desiredKey = Array.from(desired).sort((a, b) => a - b).join(",");
  // 后台 discovery 触发的对账遇到持久失败（例如 frps 端口被别的机器占用）时退避 5 分钟，
  // 避免每 15 秒 write→restart→rollback 抖动；显式 create/delete/ports/startup 不受此限制。
  if (lastFailedKey === desiredKey && (Date.now() - lastFailedAt) < 5 * 60 * 1000 &&
      !/^(create|delete|ports|startup)/.test(String(reason || ""))) {
    result.ok = false;
    result.error = "previous reconcile failed for same card port set; backing off";
    return result;
  }
  const plan = buildText(original, desired);
  if (!plan.add.length && !plan.remove.length) {
    lastFailedKey = "";
    return result;
  }
  try {
    backupAndWrite(plan.text);
  } catch (e) {
    result.ok = false;
    result.error = "write " + CONFIG_FILE + " failed: " + (e && e.message || e);
    console.error("[frpc] " + result.error);
    return result;
  }
  const v = await restartAndVerify(plan.add);
  if (!v.ok) {
    console.error("[frpc] reconcile(" + (reason || "manual") + ") failed: " + v.error);
    try {
      backupAndWrite(original);
      await restartAndVerify([]);
    } catch (e) {
      console.error("[frpc] rollback failed: " + (e && e.message || e));
    }
    result.ok = false;
    result.failed = plan.add;
    result.error = v.error;
    lastFailedKey = desiredKey;
    lastFailedAt = Date.now();
    return result;
  }
  lastFailedKey = "";
  result.added = plan.add;
  result.removed = plan.remove;
  console.log("[frpc] reconcile(" + (reason || "manual") + "): +[" + plan.add.join(",") + "] -[" + plan.remove.join(",") + "]");
  return result;
}

let chain = Promise.resolve();
let lastFailedKey = "";
let lastFailedAt = 0;
function schedule(reason) {
  chain = chain
    .then(() => reconcile(reason))
    .catch(e => { console.error("[frpc] reconcile(" + (reason || "manual") + ") error: " + (e && e.message || e)); });
  return chain;
}

function getRules() {
  let text = "";
  try { text = fs.readFileSync(CONFIG_FILE, "utf8"); } catch (e) { return { ok: false, error: String(e && e.message || e), config: CONFIG_FILE }; }
  const existing = parseManaged(text);
  const desired = desiredPorts();
  return {
    ok: true,
    config: CONFIG_FILE,
    container: CONTAINER,
    managed_range: [MANAGED_MIN, MANAGED_MAX],
    sections: existing.map(s => s.name),
    desired: Array.from(desired).sort((a, b) => a - b),
    missing: Array.from(desired).filter(p => !existing.some(s => s.port === p)).sort((a, b) => a - b),
    extra: existing.filter(s => !desired.has(s.port)).map(s => s.port).sort((a, b) => a - b),
  };
}

module.exports = {
  CONFIG_FILE, CONTAINER, MANAGED_MIN, MANAGED_MAX,
  isManagedPort, section, ruleLines, parseManaged, desiredPorts,
  reconcile, schedule, getRules,
};
