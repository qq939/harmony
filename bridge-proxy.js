const http = require('http');
const fs = require('fs');
let cache = { engine: 'llama', at: 0 };
function engine() {
  const now = Date.now();
  if (now - cache.at < 1500) return cache.engine;
  try { const j = JSON.parse(fs.readFileSync('/harmony/state/llm-engine.json', 'utf8')); cache = { engine: j.engine || 'llama', at: now }; } catch (e) { cache = { engine: 'llama', at: now }; }
  return cache.engine;
}
function upstream(e) { return e === 'strata' ? 'http://127.0.0.1:27845' : 'http://127.0.0.1:27843'; }
const srv = http.createServer((req, res) => {
  const target = new URL(req.url, upstream(engine()));
  const opts = { method: req.method, headers: Object.assign({}, req.headers, { host: target.host }) };
  const preq = http.request(target, opts, (pres) => {
    res.writeHead(pres.statusCode, pres.headers);
    pres.pipe(res);
  });
  preq.on('error', (e) => { res.writeHead(502); res.end(JSON.stringify({ error: 'bridge upstream ' + target.host + ': ' + e.message })); });
  req.pipe(preq);
});
srv.listen(20001, '0.0.0.0', () => console.log('llm bridge 20001 up'));