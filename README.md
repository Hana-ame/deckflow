# DeckFlow

极简事实画布，只保留两类卡片、平移缩放与三个 MCP 工具。

- 在线演示（静态页）：<https://hana-ame.github.io/deckflow/>
- 本机完整服务（含 MCP / pi-runner）：`npm run build && npm start` → <http://127.0.0.1:3000/>（需本机 pi-runner 运行在 `127.0.0.1:4000`）

## 规则

- **text 卡片**：最简文本框，只存一段文本；用来整理知识库时只写 `知识 path + 标题`（短文本）。
- **默认初始画布**：7 张关于本画布自身规则的短文本卡（卡片类型、画布操作、Agent 执行、MCP 三工具、dB 规则、知识库卡片写法、查询轨迹日志，不出现项目名称）+ 1 张 agent 卡 + 1 条 latent edge。网页标题、meta 与页面内不显示项目名称；画布修改即时写库，不内建撤销功能。
- **agent 卡片**：模型（`provider/model`，默认 `sensenova/sensenova-6.8-flash-lite`）+ Prompt + 执行按钮。执行只跑一轮：通过本机 pi-runner 的 `pi` 后端（`backend=pi`、provider/model 来自卡片）运行；pi 保留默认基础工具 `read` / `bash` / `edit` / `write`，画布 MCP 说明放在 workspace 的 skill `skills/canvas/SKILL.md` 中（agent-facing 名称中性为 `canvas`，不暴露项目名），MCP 配置随 skill 以 `exposure: deferred` 挂载，只在任务需要时通过 `tool_search` 加载 `recall_facts` / `set_db` / `set_position`。agent 自己决定 dB 并调取事实（可多次调整）；**以最终得出结论所用的 dB 为准**，同一轮触及的连线统一写为该 dB；答案最后追加为一条普通 text 卡片，落库前会把残留项目名替换为「本画布」。
- **画布**：拖卡片移动；拖空白无限平移；滚轮缩放。hover 卡片时高亮相关卡片并显示连线与 dB。
- **连线 key**：二元数组 `[src, dst]`（如 `["text-seed", "agent-seed"]`）；来源可以是 text 或 agent 卡片，目标是 agent 卡片。
- **统一 DB**：画布、MCP、pi-runner 对接入口共用一个 SQLite 文件（默认 `data/deckflow.db`，`DECKFLOW_DB_PATH` 可覆盖；测试用 `:memory:`）。
- **静态页**：GitHub Pages 只展示静态画布；MCP、Agent 执行与统一 DB 需运行本机服务。

## MCP

JSON-RPC 2.0：`POST /mcp`，只提供三个工具：

- `recall_facts`：`{ "agentId": "agent-seed", "db": -10 }`
  - 按指定 agent + dB 调取画布上的其他 text/agent 卡片。
  - dB 同时写入这些卡片到该 agent 的连线：0 dB 召回 1 张，-10 召回 3 张，-20 召回 5 张…（每低 10 dB 多 2 张，范围 0 ~ -200）。
- `set_db`：`{ "key": ["text-seed", "agent-seed"], "db": -20 }`
  - 修改一条已有连线的 dB，写回统一 DB；dB 范围 0 ~ -200，按 10 对齐。
- `set_position`：`{ "nodeId": "text-seed", "x": 320, "y": 640 }`
  - 修改节点在画布上的坐标并写回统一 DB；画布拖动也写同一 `node.x / node.y`。

```bash
curl -s http://127.0.0.1:3000/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"set_db","arguments":{"key":["text-seed","agent-seed"],"db":-20}}}'
```

pi-runner 对接：`POST /fn/deckflow/agent`，函数模块 `functions/deckflow/agent.cjs` 导出 `{ main, testCases }`；`POST /fn/deckflow/agent/test` 在独立内存 DB 上跑 `testCases`。执行时每次创建临时 workspace（默认 `data/agent-workspaces/<runId>`，可用 `DECKFLOW_AGENT_WORKSPACE_ROOT` 覆盖），把 `skills/canvas/` 的 `SKILL.md` 装到 `.pi/skills/canvas/SKILL.md`，并把 skill 自带的 `mcp.json` 模板渲染为 `.pi/mcp.json`（`canvas` 指向本机 `/mcp`，`exposure: deferred`，由 skill 说明何时通过 `tool_search` 加载工具）；agent prompt 与 `.pi/settings.json` 不再写死 MCP 工具，基础工具保持 pi 默认值。随后调用 pi-runner 的 `POST /pi/admin/sessions/deckflow/<runId>/prompt`（`backend=pi`、`toolProfile=full`、`workdir` 指向该临时目录、`provider`/`model` 来自卡片），轮询 `/state` 取 `outputText`，最后 `/reset` 清场并删除临时目录。默认 pi-runner 地址 `http://127.0.0.1:4000`，可用 `DECKFLOW_PI_RUNNER_URL` / `DECKFLOW_PI_RUNNER_ADMIN_KEY` / `DECKFLOW_PI_TIMEOUT_MS` 覆盖；测试与 CI 使用 `tests/fixtures/fake-pi-runner.cjs` 桩。

查询轨迹日志：每次 `POST /fn/deckflow/agent` 查询都会向 `DECKFLOW_QUERY_LOG_PATH`（默认 `data/query-log.jsonl`）追加一条 JSONL 记录，含 `id`、`status`、`agentId`、`model`、`prompt`、`answer`、`db`、`calls[{db, factIds}]`、`trajectory`（按时间记录 `recall_facts` / `set_db` / `set_position` 调用及返回，含返回卡片快照）、`resultFactId`、`edges`（该 agent 查询结束时的入边 `[key, db]`），以及该 agent 所有 `text -> agent` 入边的权重审计字段：`textEdgeCount`、`textWeightSum`（`Σ 10^(db/10)`，目标 1）、`textTotalDb`（`10*log10(textWeightSum)`，目标 0 dB）、`textWeightWithinTarget`。`GET /api/query-logs?limit=50&agentId=<id>` 可读取；`POST /api/query-logs/:id/apply-db` 会从 `answer` 自动识别被引用的 text 卡（也支持显式 `references:[textId]`），把被引用卡设为强参考组、其余已挂 text 卡保持原相对权重，再把该 agent 的所有 `text -> agent` 边按线性功率归一化到 `Σ 10^(db/10) = 1`（总 0 dB；边值允许小数 dB），并创建缺失的被引用边。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/health` | 存活与图统计 |
| `GET` | `/api/state` | 读取当前图 |
| `GET` | `/api/query-logs` | 查询轨迹日志（`?limit=50&agentId=`） |
| `POST` | `/api/query-logs/:id/apply-db` | 把日志中答案引用的 text 卡归一化为权重组（`Σ 10^(db/10)=1`，可选 `references`） |
| `POST` | `/api/sync` | 画布写入统一 DB |
| `POST` | `/mcp` | MCP JSON-RPC 2.0（`recall_facts`、`set_db`、`set_position`） |
| `POST` | `/fn/:folder/:name` | pi-runner 函数入口（同时写查询轨迹日志） |
| `POST` | `/fn/:folder/:name/test` | 运行函数 `testCases` |

## 开发

```bash
npm install
npm run dev       # 开发模式 http://127.0.0.1:3000
npm run build && npm start   # 本地生产部署 http://127.0.0.1:3000
npm run lint      # tsc --noEmit
npm test          # node:test + tsx
npm run build     # vite build
npm start         # 构建后用 Express 提供 dist + API
npm run verify    # lint + test + build
```

## 部署

- `CI`：push / PR 跑 lint、test、build 与本地服务 smoke。
- `Deploy Pages`：push main 构建静态页到 GitHub Pages；MCP 与 Agent 执行使用本机服务。
- 本机完整数据库、MCP 与 Agent 执行需要 `npm run dev` / `npm start`，并且本机 pi-runner 已在 `DECKFLOW_PI_RUNNER_URL`（默认 `http://127.0.0.1:4000`）运行。