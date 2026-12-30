"use strict";
// Harmony card runtime (native sample + docker sample). Contract: listen on CARD_PORT (8082 in docker),
// expose GET /health; workspace RO at CARD_SLOT, data RW at CARD_DATA; optional /ask/claude via llm-hub.
const http = require("http");
const fs = require("fs");
const path = require("path");
const name = process.argv[2] || process.env.CARD_NAME || "card";
const port = Number(process.argv[3] || process.env.CARD_PORT || 8082);
const slot = process.argv[4] || process.env.CARD_SLOT || path.join(__dirname, "workspaces", name);
const dataDir = process.env.CARD_DATA || path.join(slot, "data");
const runtime = process.env.HARMONY_CARD_RUNTIME || "native";
const llmHub = !!(process.env.HARMONY_LLM_HUB_URL && process.env.HARMONY_LLM_HUB_TOKEN);
const llmUrl = process.env.HARMONY_LLM_HUB_URL || "";
const llmToken = process.env.HARMONY_LLM_HUB_TOKEN || "";
const llmProfile = process.env.HARMONY_LLM_HUB_PROFILE || "";
const thinkingLevel = process.env.HARMONY_THINKING_LEVEL || "";
function send(res, status, body, type = "application/json; charset=utf-8") {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  res.writeHead(status, { "content-type": type, "content-length": data.length, "cache-control": "no-store" });
  res.end(data);
}
function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let total = 0;
    req.on("data", c => { total += c.length; if (total > limit) { reject(new Error("body too large")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
async function askHub(message, system) {
  const body = { message, max_tokens: 1024 };
  if (system) body.system = system;
  const resp = await fetch(llmUrl.replace(/\/$/, "") + "/api/llm-hub/ask", {
    method: "POST",
    headers: { "content-type": "application/json", "x-harmony-hub-token": llmToken },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(600000),
  });
  const text = await resp.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: resp.status, data };
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/health") {
      return send(res, 200, JSON.stringify({
        ok: true, card: name, port, pid: process.pid, runtime,
        llmHub, llmProfile: llmHub ? llmProfile : null,
        llmHubTokenPresent: llmHub,
        thinkingLevel: thinkingLevel || null,
        workspace: slot, workspaceRole: runtime === "docker" ? "ro" : "rw",
        dataDir, uptime: Math.round(process.uptime()),
      }));
    }
    if (url.pathname === "/ask/claude" && req.method === "POST") {
      if (!llmHub) return send(res, 503, JSON.stringify({ error: "llm-hub is not enabled for this card" }));
      let body = {}; try { body = JSON.parse((await readBody(req)) || "{}"); } catch {}
      const message = String(body.message || body.prompt || "").trim();
      if (!message) return send(res, 400, JSON.stringify({ error: "message is required" }));
      try {
        const out = await askHub(message, body.system);
        if (out.status !== 200 || out.data.error) return send(res, out.status === 200 ? 502 : out.status, JSON.stringify({ error: out.data.error || "llm-hub request failed", detail: out.data }));
        return send(res, 200, JSON.stringify({ ok: true, reply: out.data.reply || out.data.text || "", profile: out.data.profile, model: out.data.model, via: "llm-hub" }));
      } catch (e) {
        return send(res, 502, JSON.stringify({ error: "llm-hub unreachable: " + (e && e.message || e) }));
      }
    }
    if (url.pathname === "/readme") {
      const p = path.join(slot, "README.txt");
      return send(res, 200, fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "(no README.txt)", "text/plain; charset=utf-8");
    }
    if (url.pathname === "/data") {
      let files = []; try { files = fs.readdirSync(dataDir); } catch {}
      return send(res, 200, JSON.stringify({ ok: true, dataDir, files }));
    }
    if (url.pathname === "/") {
      let files = []; try { files = fs.readdirSync(slot); } catch {}
      return send(res, 200, "<!doctype html><meta charset=\"utf-8\"><title>" + esc(name) + "</title>" +
        "<style>body{font-family:ui-monospace,Menlo,monospace;background:#f5efe2;color:#222;margin:3rem}code{background:#e4d9c3;padding:.15rem .35rem}</style>" +
        "<h1>" + esc(name) + "</h1><p>card pid <code>" + process.pid + "</code> · port <code>" + port + "</code> · runtime <code>" + esc(runtime) + "</code></p>" +
        "<p>workspace: <code>" + esc(slot) + "</code> · llmHub: <code>" + (llmHub ? ("on (" + esc(llmProfile) + ")") : "off") + "</code> · thinking: <code>" + esc(thinkingLevel || "-") + "</code></p>" +
        "<p>files: " + esc(files.join(", ")) + "</p><p><a href=\"readme\">README.txt</a> · <a href=\"health\">/health</a> · <a href=\"data\">/data</a></p>", "text/html; charset=utf-8");
    }
    return send(res, 404, JSON.stringify({ error: "not found" }));
  } catch (e) {
    return send(res, 500, JSON.stringify({ error: String(e && e.message || e) }));
  }
});
server.listen(port, process.env.CARD_HOST || "0.0.0.0", () => console.log("card", name, "listening on", port, "slot", slot, "runtime", runtime, "llmHub", llmHub));
