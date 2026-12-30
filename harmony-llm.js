const http = require('http');
const fs = require('fs');
const path = require('path');
const CARDS = '/harmony/state/cards.json';
const ACTIVE = '/harmony/state/llm-active-card.json';
const HUB = 'http://host.docker.internal:20000';
const TOKEN = process.env.HARMONY_CONTROL_TOKEN || 'CHANGE_ME';
let cache = { engine: 'llama', at: 0 };
function engine() {
  const now = Date.now();
  if (now - cache.at < 1500) return cache.engine;
  try { const j = JSON.parse(fs.readFileSync('/harmony/state/llm-engine.json', 'utf8')); cache = { engine: j.engine || 'llama', at: now }; } catch (e) { cache = { engine: 'llama', at: now }; }
  return cache.engine;
}
function upstream(e) { return e === 'strata' ? 'http://host.docker.internal:27845' : 'http://host.docker.internal:27843'; } // 容器内 127.0.0.1 不是宿主机（2026-12-29 修）
function cards() { try { return JSON.parse(fs.readFileSync(CARDS, 'utf8')) || {}; } catch (e) { return {}; } }
function activeTarget() { try { return String(JSON.parse(fs.readFileSync(ACTIVE, 'utf8')).target || ''); } catch (e) { return ''; } }
function activeCard() { const t = activeTarget(); return t.startsWith('card:') ? t.slice(5) : ''; }
function cardBase(name) { const c = cards()[name]; return c && c.port ? 'http://host.docker.internal:' + Number(c.port) : null; }
function proxy(req, res, base, targetPath, extraHeaders) {
  let target;
  try { target = new URL(targetPath || req.url, base); } catch (e) { res.writeHead(400); return res.end('bad target'); }
  const headers = Object.assign({}, req.headers, extraHeaders || {}, { host: target.host });
  const preq = http.request(target, { method: req.method, headers }, (pres) => {
    res.writeHead(pres.statusCode, pres.headers); pres.pipe(res);
  });
  preq.on('error', (e) => { if (!res.headersSent) { res.writeHead(502, { 'content-type': 'application/json' }); } res.end(JSON.stringify({ error: 'harmony-llm forward ' + target.host + ': ' + e.message })); });
  req.pipe(preq);
}
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = u.pathname;
  const q = u.search || '';
  // Fixed target API: let hub enforce single-active + card capabilities.
  if (p === '/api/on' || p === '/api/off' || p === '/api/status' || p.startsWith('/api/llm/')) {
    return proxy(req, res, HUB, req.url, { 'x-control-token': TOKEN });
  }
  // Only the currently active card's API is forwarded by name.
  let m = p.match(/^\/card\/([^/]+)(\/.*)?$/);
  if (m) {
    const name = decodeURIComponent(m[1]); const base = cardBase(name);
    if (!base) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'card not found: ' + name })); }
    if (name !== activeCard()) { res.writeHead(403, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'card is not active: ' + name, active: activeCard() || null })); }
    const rest = m[2] || '/'; return proxy(req, res, base, rest + q);
  }
  const seg = p.split('/')[1] ? decodeURIComponent(p.split('/')[1]) : '';
  if (seg && cards()[seg]) {
    if (seg !== activeCard()) { res.writeHead(403, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'card is not active: ' + seg, active: activeCard() || null })); }
    const rest = p.slice(seg.length + 1) || '/'; return proxy(req, res, cardBase(seg), rest + q);
  }
  // Model API always goes to the active LLM engine.
  if (p.startsWith('/v1/') || p === '/metrics' || p === '/slots' || p === '/unload' || p === '/load') {
    return proxy(req, res, upstream(engine()), req.url);
  }
  // Everything else goes to the active card; if no card is active, the LLM engine.
  const ac = activeCard();
  if (ac) { const base = cardBase(ac); if (base) return proxy(req, res, base, req.url); }
  if (p === '/health') return proxy(req, res, upstream(engine()), req.url);
  return proxy(req, res, upstream(engine()), req.url);
});
srv.listen(8082, '0.0.0.0', () => console.log('harmony-llm forwarder 8082 up (host 20001)'));