# harmony-mvp (Mac mini topology test)

This is a native-process MVP of the HUBCARD/harmony topology, not the full
production implementation. It tests: Edge Host routing, card subdomains,
unknown-subdomain 404, hub/card separation, and shared workspace visibility.

Not yet tested here: Docker container contract, read-only card mount,
harness-parity UI, frp/TLS public Edge, WebSocket terminal.

The Mac mini has no Docker/Colima; cards are detached Node processes on
127.0.0.1:18182+ and Edge routes by Host from :8443. Names use
*.harmony.lvh.me (lvh.me resolves to 127.0.0.1).

Files: hub.js, card.js, edge.js, certs/, state/, workspaces/, logs/, test-results/.

---

## LLM profiles (updated 2026-12-24)

Per user instruction: only `harmony-llm` is kept from the old set (qwen38local /
ai4090-local / deepseek / webqwen removed), and the DSH (deepseek-harness)
`llm-pi-ai` providers are synced in (harmony-llm already configured, not duplicated):

- harmony-llm — harmony base LLM component (llama.cpp/Strata dual engine, single
  active; base_url/model switched dynamically by applyHarmonyModel()).
  Current: meta-models/Muse-Glimmer-30B via http://host.docker.internal:27843/v1
  (strata alternative: http://host.docker.internal:27845/v1, qwen4-35b-a3b).
- ai4090 — DSH provider ai4090: http://ai4090.dimond.top/v1, qwen4-35b-a3b-compact
- gpu — DSH provider gpu: https://gpu.dimond.top/v1, qwen4-35b-a3b-compact
- mac — DSH provider mac: http://mac.dimond.top/v1, meta/muse-glimmer-1.5
- minimax-cn — DSH provider minimax-cn: https://api.minimaxi.com/anthropic,
  MiniMax-M3.1-Flash

All accept env overrides (HARMONY_LLM_<PROVIDER>_BASE_URL / _MODEL / _KEY).
Current profile: harmony-llm (state/llm-profile.json).

## 部署环境变量（仓库版已脱敏，部署时注入，勿写回代码）
- HARMONY_CONTROL_TOKEN：控制面 token
- HARMONY_ENGINE_KEY：本地推理引擎 api key
- HARMONY_LLM_HARMONY_LLM_KEY / HARMONY_LLM_AI4090_KEY / HARMONY_LLM_GPU_KEY / HARMONY_LLM_MAC_KEY：各 LLM 出口 key
- HARMONY_LLM_MINIMAX_CN_KEY / HARMONY_LLM_DEEPSEEK_V41_FLASH_KEY：云端模型 key
- frp/frpc-harmony.ini 的 token 部署时替换 CHANGE_ME

## frpc 规则管理（2026-12-31）

2026-12-31 起 harness 与 harmony 各用独立 frpc：harness 走 `hermit-frpc` /
`frpc-harness.ini`（端口 `<20000`），harmony 走 `harmony-frpc` /
`frpc-harmony.ini`（端口 `2xxxx`）。

- `frpc.js` 在 hub 进程内按 `state/cards.json` 对账：卡片主端口和
  `extraPorts` 中 `20000-29999` 的宿主端口写入 `[harness-<port>]` 段，
  卡片删除/端口移除后同步删段；改动后重启 `harmony-frpc` 并检查日志
  `start proxy success`，失败自动回滚。
- 触发点：建卡、删卡、端口弹窗保存、发现扫描（API 扫描与周期 discovery）、
  hub 启动。
- 可调环境变量：`HARMONY_FRPC_CONFIG`（默认 `<root>/frp/frpc-harmony.ini`）、
  `HARMONY_FRPC_CONTAINER`（默认 `harmony-frpc`）、
  `HARMONY_FRPC_PORT_MIN` / `HARMONY_FRPC_PORT_MAX`（默认 20000 / 29999）。
- `GET` 调试：在 hub 容器内执行
  `node -e 'console.log(require("/harmony/frpc.js").getRules())'`。
