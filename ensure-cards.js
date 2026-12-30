"use strict";
// Deploy supervisor helper: ensure every harmony-managed card is running, then run the discovery adapter
// for agent-created background containers / services (harness-style naming + port scan).
// native -> respawn card.js when not running (env rebuilt from cards.json + state/llm-hub-tokens.json)
// docker -> 不再保活（Jim 2026-12-30 决定 C）：harmony 排他，一次只激活一张卡，
//   切换停掉的 docker 卡必须停着；保安 ensure-cards 若 docker start 拉回非 active 卡就破坏排他
//   （20089/20090 无 discovered 标签曾被停后约49秒拉回）。active 卡的保活改由 hub.js 的
//   LLM 仪表盘巡检负责（llmKeepaliveTick，只看当前 active 卡）。discovered 卡仍归 discovery。
// Workspace files are never touched.
const rt = require("./cards.js");
(async () => {
  const out = [];
  try {
    await rt.withLock(async () => {
      const cards = rt.loadCards();
      const list = Object.values(cards);
      for (const card of list) {
        try {
          if (card.discovered) { out.push("discovered " + card.name + ": owned by discovery (" + (card.discovery || "?") + ")"); continue; }
          if (card.runtime === "docker") {
            // C方案（2026-12-30）：docker 卡不保活，排他说了算；active 卡保活在 hub.js llmKeepaliveTick。
            out.push("docker " + card.name + ": keepalive off (exclusive; dashboard keeps active card only)");
          } else {
            const r = await rt.ensureNativeCard(card);
            out.push("native " + card.name + ": " + r.action + (r.health ? " health=" + r.health : ""));
          }
        } catch (e) { out.push("ERROR " + card.name + ": " + (e && e.message || e)); }
      }
      rt.saveCards(cards);
    }, 10000);
  } catch (e) {
    out.push("ensure-cards skipped: " + (e && e.message || e));
  }
  // Discovery runs after the ensure lock is released (it takes the same lock itself).
  try {
    if (process.env.HARMONY_DISCOVERY_DISABLE === "1") {
      out.push("discovery disabled");
    } else {
      const d = await rt.discoverCards({ reason: "ensure-cards" });
      if (d.added.length || d.updated.length || d.removed.length) out.push("discovery: +[" + d.added.join(",") + "] ~[" + d.updated.join(",") + "] -[" + d.removed.join(",") + "]");
      else out.push("discovery: none (scanned=" + d.scannedPorts + " open=" + d.openPorts + " docker=" + d.docker + ")");
    }
  } catch (e) { out.push("discovery skipped: " + (e && e.message || e)); }
  if (out.length) console.log("[" + rt.tag() + "] " + out.join(" | "));
})();
