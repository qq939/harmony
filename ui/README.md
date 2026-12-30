# Harmony UI（harness 对齐版 · ai4090 · 2026-12-20）

> 位置：ai4090 `G:\harmony\ui\`（staging：`probes/migrate_ai4090/stage/harmony/ui/`）  
> 生产入口：`https://harmony.dimond.top/?token=CHANGE_ME`（控制面板）· `https://harmony.dimond.top/tools?token=CHANGE_ME`（工具页）  
> 对齐证据：`compare/align20261220/compare.html`（在线 `https://harmony.dimond.top/ui/compare/align20261220/compare.html?token=CHANGE_ME`）  
> 改动/验证/规则/遗留全文：`HARMONY_ALIGN_NOTES.md`（workspace 根；本目录 `compare/align20261220/HARMONY_ALIGN_NOTES.md` 为副本）。

## 1. 文件清单

| 文件 | 大小 / 校验 | 说明 |
|---|---|---|
| `index.html` | 73418 B，md5 `F95FA8784484D25C574BA6927EC0B72E` | live harness 控制面板（65747 B 快照）最小增量：**仅 LLM Hub 开关**；diff 191 行（`compare/align20261220/align20261220_harness_vs_index.diff`） |
| `tools.html` | 16806 B，md5 `b6c2cf590a65ecf20cd24b8663799057` | 19081 工具知识库页克隆（2026-12-18 交付，未改）；`/tools` 200、`/api/tools` 6 条、`/p/<name>/` 200 |
| `static/ports.js` | 9395 B，md5 `a624cfb6525a4eef772ff15959f8de37` | harness `/static/ports.js?v=4` 原文件 |
| `README.md` | 本文件 | 当前状态 / 规则 / 入口 |
| `compare/align20261220/` | 50+ 文件 | **本轮新证据**：对照图、差异热图、几何/像素数据、生产实拍、创建/切换/删除、发现卡、`compare.html`、`HARMONY_ALIGN_NOTES.md` |
| `compare/` 根目录 | 旧 108 文件 | **历史存档**（2026-12-18/20 Mac 时期证据；含 19081 工具页 0 像素差异对照），未覆盖 |

## 2. UI = harness + 仅 LLM Hub 开关

- 基线：live harness 控制面板 2026-12-20 快照（65747 B，md5 `BF9A4FACCF20FB48AAACF3290CFEB1BA`；与 `probes/harness_ref_19080.html` 仅 BOM/换行差）。
- **保留（唯一可见增量）**：
  - 创建区主行 `☑ 接入 LLM Hub`（名称输入与「一键创建」之间）；默认 claude / openclaw = 开、ollama = 关；创建 body 必带 `llmHub:boolean`。
  - 展开卡片 9 按钮之上：`☑ 接入 LLM Hub` + 状态徽标（`已接入 LLM Hub` 绿 / `未接入 LLM Hub` 灰）+ 保存反馈；切换 `POST /api/agents/<name>/llm-hub {llmHub:boolean}`；失败红字 `保存失败：…` + 日志 ERROR + 回滚；5s 轮询同步。
- **数据适配（不改变外观）**：`running` 链接用 `item.url`（子域名入口）；`SSH:` 空值显示 `-`；类型下拉跳过 `container`（后端已只返 3 项，兜底）。
- **已移除**（按 lead 2026-12-20 确认）：基础镜像 image 输入、运行环境/高级（runtime/command）、运行方式/镜像信息、删除卡片、`#load-error` 错误条与错误分支、`?token=` 兼容层。
- **auth**：与 harness 相同——`https://harmony.dimond.top/?token=CHANGE_ME` 下发 `ctl_token` HttpOnly cookie（30 天）；页面内 `/api/*` 走 cookie；无 token 首访 401。Chrome 实测通过。
- **保留 harness 原文**：`Harness Control 19080` / `HARNESS` / 创建类型副标题（`端口从 19081 递增，容器名格式：端口号-容器名称。`）/ 9 按钮顺序 / 思考档位 / HARNESS 出口弹窗 / 创建成功 notice 原文。

## 3. 与后端对齐的规则（2026-12-20）

- 类型：`GET /api/agent-types` → `claude / ollama / openclaw@2026.2.9`（3 项，无 container；UI 不开放镜像/容器类型）。
- 正常创建：`POST /api/agents {type,name,cpu_cores,llmHub}` → native 样例卡（与 harness 创建一致）；端口从 **19081** 递增；`container_name = <端口>-<名称>`（全名如 `19099-foo` 尊重该端口）；列表按 `host_port` 升序。
- 既有 7 卡保留原名/原端口：`card-ocs:18182`、`card-html-viewer:18183`、`card-container:18184`、`card-llm-native:18185`、`skydive:18186`（native 5）+ `card-docker-node:18187`、`card-docker-busybox:18188`（docker 2，ai4090 Docker 就绪后 healthy）。
- 多镜像/发现卡由后端实现：docker 命名规则/label/端口 + 127.0.0.1 端口扫描 + `/health` 200；UI 按 `GET /api/agents` 展示，不显示镜像；发现卡与普通卡同构，`llmHub` 默认 false，可在展开行切换（docker 发现+runSpec 可切；端口扫描来源 409 红字回滚）。`/api/discovery` 查规则；`POST /api/discovery/scan` 立即扫描。
- 删除入口/错误条移除后：`DELETE /api/agents/<name>` 等 API 保留给脚本/后台；LLM Hub 自身失败仍红字回滚；创建失败仍走 harness 原 notice。

## 4. 验证摘要（详见 `compare/align20261220/compare.html` / `VERIFY` 数据）

- **像素/几何**（harness live vs 新 UI + mock 19091，42 卡同源）：默认页 >24 差异 0.08%，bbox `x=512..701, y=102..137`（仅 LLM Hub 复选框 190×36）；卡片列表 y≥200 **0 差异**；DOM 几何除 `createBtn` +115.8px 外全部 0；展开卡 y=200..650 0 差异、LLM Hub 行 43px、9 按钮顺序不变。
- **生产创建/切换/删除**：`19099-alignprobe` 创建成功（notice `已创建 19099-alignprobe（344ms，端口规则后台生效）`；API host_port=19099、llmHub=true、healthy、url 子域名）；LLM off/on API 一致；`DELETE` 后回 7 卡，workspace 保留；JS 异常 0。
- **发现卡**：真实 docker 后台容器 `19090-docker-demo`（agent `docker run`，非 harmony 创建）被发现并按 harness 卡片展示（`container · 19090:8082 · SSH:-`）；UI 切 LLM Hub on 成功（API `llmHub=true, runtime=docker, healthy, discovery=docker`，后端按 runSpec 重建并注入 `HARMONY_LLM_HUB_*`）；端口扫描发现卡 `18190-demo` / `19085-writer` 同样正常展示。发现测试卡由后端清理，最终稳定态 7 卡全 healthy。
- **其他**：`/tools` 200、`/p/card-ocs/` 200；`/api/health` docker:true；旧 7 卡未动；`ssh_port:null → SSH:-`。

## 5. 遗留 / 注意

- LLM 上游 `http://dimond.top:21234` 在 ai4090 不可达 → `send-message`/`claude-ask` 实际对话会 502（环境问题，后端待 env 可配）；LLM Hub 开关/current-model/重建不受影响。
- Docker 停止时 2 张 docker 卡显示 `missing`（harness 原样式：warn 字 + 绿灯，因 state=idle）；Docker 就绪即恢复 running/healthy。
- 旧 7 卡为历史命名/端口（`card-*` / 18182-18188）；新卡/发现卡按 19081+ / `<port>-<name>`；副标题为 harness 原文，实际以 hub 为准。
- 删除入口、错误条按 lead 要求与 harness 一致（移除）；如需恢复删除入口可 1 行加回。
- 工具页沿用 19081 克隆（文案/`doc_md` 为 harness 风格/自动生成）；旧 tools 对照证据在 `compare/` 历史存档。
- 旧证据未覆盖；新证据全部在 `compare/align20261220/`。
