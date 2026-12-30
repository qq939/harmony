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
