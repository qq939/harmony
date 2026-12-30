const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = __dirname;
// Domains served by this edge: apex -> hub, <card>.<domain> -> card.
// HARMONY_DOMAIN stays supported; HARMONY_DOMAINS accepts a comma-separated list.
const DEFAULT_DOMAINS = ['harmony.lvh.me', 'harmony.dimond.top'];
const PRIMARY_DOMAIN = (process.env.HARMONY_DOMAIN || 'harmony.lvh.me').toLowerCase();
const DOMAINS = Array.from(new Set((((process.env.HARMONY_DOMAINS || DEFAULT_DOMAINS.join(',')) + ',' + PRIMARY_DOMAIN)
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean))));
const DOMAIN = PRIMARY_DOMAIN;
const PORT = Number(process.env.EDGE_PORT || 8443);
const HUB_PORT = Number(process.env.HUB_PORT || 19080);
const STATE = path.join(ROOT, 'state', 'cards.json');
const cert = fs.readFileSync(path.join(ROOT, 'certs', 'cert.pem'));
const key = fs.readFileSync(path.join(ROOT, 'certs', 'key.pem'));
function cards() { try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return {}; } }
function targetFor(hostname) {
  const host = String(hostname || '').trim().split(':')[0].toLowerCase();
  if (!host) return null;
  for (const domain of DOMAINS) {
    if (host === domain) return { port: HUB_PORT, kind: 'hub', domain };
    const suffix = '.' + domain;
    if (host.endsWith(suffix)) {
      const name = host.slice(0, -suffix.length);
      if (!/^[a-z0-9_-]+$/.test(name)) return null;
      const c = cards()[name];
      return c ? { port: c.port, kind: 'card', name, domain } : null;
    }
  }
  return null;
}
// Pick the host used for routing. Prefer Host, but fall back to X-Forwarded-Host so a
// reverse proxy that rewrites Host to the upstream address still routes correctly.
function effectiveHost(req) {
  const candidates = [
    String(req.headers.host || '').trim(),
    String(req.headers['x-forwarded-host'] || '').split(',')[0].trim()
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (targetFor(candidate)) return candidate;
  }
  return candidates[0] || '';
}
function handle(req, res) {
  const host = effectiveHost(req);
  const t = targetFor(host);
  if (!t) {
    const body = '<!doctype html><meta charset="utf-8"><title>404 - card not found</title>' +
      '<body style="font-family:system-ui;background:#111;color:#eee;padding:3rem"><h1>404</h1>' +
      '<p>卡片不存在：' + String(host).replace(/[<>&]/g, '') + '</p></body>';
    res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(body);
  }
  // Forward the canonical (matched) host, and tell the hub whether this hop arrived over TLS
  // so it can build links with the right scheme when no proxy X-Forwarded-Proto is present.
  const headers = { ...req.headers, host, 'x-harmony-edge-proto': req.socket.encrypted ? 'https' : 'http' };
  const cc = t.kind === "card" ? cards()[t.name] : null;
  const upHost = (cc && cc.runtime === "docker") ? (process.env.HARMONY_DOCKER_CARD_HOST || "host.docker.internal") : (process.env.HARMONY_UPSTREAM_HOST || "127.0.0.1");
  const up = http.request({ host: upHost, port: t.port, path: req.url, method: req.method,
    headers }, r => {
    res.writeHead(r.statusCode || 502, r.headers);
    r.pipe(res);
  });
  up.on('error', e => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('upstream error: ' + e.message);
  });
  req.pipe(up);
}
const httpsServer = https.createServer({ cert, key }, handle);
httpsServer.listen(PORT, '0.0.0.0', () => console.log('edge https listening on', PORT, 'domains', DOMAINS.join(',')));
const httpPort = Number(process.env.EDGE_HTTP_PORT || 8080);
if (httpPort) {
  http.createServer(handle).listen(httpPort, process.env.EDGE_HTTP_BIND || '127.0.0.1', () => console.log('edge http test listening on', httpPort));
}
