# DeckFlow

极简事实画布，只保留两类卡片、平移缩放与 MCP 工具。

- 本机完整服务（含 SQLite / MCP / pi-runner）：`npm run dev` → <http://127.0.0.1:3000/>（需本机 pi-runner 运行在 `127.0.0.1:4000`）；或 `npm run build && npm start`。

## 规则

- **text 卡片**：最简文本框，只存一段文本；用来整理知识库时只写 `知识 path + 标题`（短文本）。
- **默认初始画布**：7 张关于本画布自身规则的短文本卡（卡片类型、画布操作、Agent 执行、MCP 工具、dB 规则、知识库卡片写法、查询轨迹日志，不出现项目名称）+ 1 张 agent 卡 + 1 条 latent edge。网页标题、meta 与页面内不显示项目名称；画布修改即时写库，不内建撤销功能。
- **agent 卡片**：模型（`provider/model`，默认 `sensenova/sensenova-6.8-flash-lite`）+ Prompt + 执行按钮 + 最近一次运行结果（显示在卡片内）。执行只跑一轮：通过本机 pi-runner 的 `pi` 后端（`backend=pi`、provider/model 来自卡片）运行；pi 保留默认基础工具 `read` / `bash` / `edit` / `write`，画布 MCP 说明放在 workspace 的 skill `skills/canvas/SKILL.md` 中（agent-facing 名称中性为 `canvas`，不暴露项目名），MCP 配置随 skill 以 `exposure: deferred` 挂载，只在任务需要时通过 `tool_search` 加载 `recall_facts` / `set_db` / `set_position` / `ask_root_agent`。agent 自己决定 dB 并调取事实（可多次调整）；**以最终得出结论所用的 dB 为准**，同一轮触及的连线统一写为该 dB；答案写回产出它的 agent 卡的结果区（不新建文本卡），其他 agent 用 `recall_facts` 读这张 agent 卡时读到的就是该结果；落库前会把残留项目名替换为「本画布」。
- **提问接口**：`POST /api/ask`，body `{ "question": "..." }`。自动选 root agent（优先 `id=root`，否则取最靠上且没有出边指向其他 agent 的 agent；边方向是 `[被召回源, 调用者 agent]`）；按 `root.prompt + "\n\n" + question` 统一拼接（system prompt 永远最前），经 `/fn/deckflow/agent` 与 pi-runner 执行一轮，答案写回 root agent 卡的结果区并写查询日志；返回 `rootAgentId`、`question`、`result`、`graph`、`stats`。MCP 同名工具 `ask_root_agent` 提供同一能力。
- **画布**：拖卡片移动；拖空白无限平移；滚轮缩放。hover 卡片时高亮相关卡片并显示连线与 dB。
- **连线 key**：二元数组 `[src, dst]`（如 `["text-seed", "agent-seed"]`）；来源可以是 text 或 agent 卡片，目标是 agent 卡片。
- **统一 DB**：画布、MCP、pi-runner 对接入口共用一个 SQLite 文件（默认 `data/deckflow.db`，`DECKFLOW_DB_PATH` 可覆盖；测试用 `:memory:`）。

## MCP

JSON-RPC 2.0：`POST /mcp`，提供四个工具：

- `recall_facts`：`{ "agentId": "agent-seed", "db": -10, "query": "可选检索词" }`
  - 按指定 agent + dB 调取画布上的其他 text/agent 卡片；agent 卡读到的是它最近一次运行的结果。
  - `query` 不传时默认使用本轮问题；已有入边权重会作为排序先验。
  - dB 同时写入这些卡片到该 agent 的连线：0 dB 召回 1 张，-10 召回 3 张，-20 召回 5 张…（每低 10 dB 多 2 张，单个 agent 最多 9 条入边；每次召回只保留本次入边，旧入边会清掉，防止入度爆炸）。
- `set_db`：`{ "key": ["text-seed", "agent-seed"], "db": -20 }`
  - 修改一条已有连线的 dB，写回统一 DB；dB 范围 0 ~ -200，允许小数（保留 6 位）。
- `set_position`：`{ "nodeId": "text-seed", "x": 320, "y": 640 }`
  - 修改节点在画布上的坐标并写回统一 DB；画布拖动也写同一 `node.x / node.y`。
- `ask_root_agent`：`{ "question": "这个画布的规则是什么？" }`
  - 向 root agent 提问；root 优先取 `id=root` 的 agent，否则取最靠上且没有出边指向其他 agent 的 agent。把 `root.prompt` 放最前、`question` 放最后统一拼接后执行一轮，返回 `rootAgentId`、`question`、`prompt`、`result`、`stats`；与 `POST /api/ask` 同一实现。

```bash
curl -s http://127.0.0.1:3000/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"set_db","arguments":{"key":["text-seed","agent-seed"],"db":-20}}}'
```

pi-runner 对接：`POST /fn/deckflow/agent`，函数模块 `functions/deckflow/agent.cjs` 导出 `{ main, testCases }`；`POST /fn/deckflow/agent/test` 在独立内存 DB 上跑 `testCases`。执行时每次创建临时 workspace（默认 `data/agent-workspaces/<runId>`，可用 `DECKFLOW_AGENT_WORKSPACE_ROOT` 覆盖），把 `skills/canvas/` 的 `SKILL.md` 装到 `.pi/skills/canvas/SKILL.md`，并把 skill 自带的 `mcp.json` 模板渲染为 `.pi/mcp.json`（`canvas` 指向本机 `/mcp`，`exposure: deferred`，由 skill 说明何时通过 `tool_search` 加载工具）；agent prompt 与 `.pi/settings.json` 不再写死 MCP 工具，基础工具保持 pi 默认值。随后调用 pi-runner 的 `POST /pi/admin/sessions/deckflow/<runId>/prompt`（`backend=pi`、`toolProfile=full`、`workdir` 指向该临时目录、`provider`/`model` 来自卡片），轮询 `/state` 取 `outputText`，最后 `/reset` 清场并删除临时目录。默认 pi-runner 地址 `http://127.0.0.1:4000`，可用 `DECKFLOW_PI_RUNNER_URL` / `DECKFLOW_PI_RUNNER_ADMIN_KEY` / `DECKFLOW_PI_TIMEOUT_MS` 覆盖；测试与 CI 使用 `tests/fixtures/fake-pi-runner.cjs` 桩。

查询轨迹日志：每次 `POST /fn/deckflow/agent`（包括 `POST /api/ask` 与 MCP `ask_root_agent` 触发的执行）查询都会向 `DECKFLOW_QUERY_LOG_PATH`（默认 `data/query-log.jsonl`）追加一条 JSONL 记录，含 `id`、`status`、`agentId`、`model`、`prompt`、`answer`、`db`、`calls[{db, factIds}]`、`trajectory`（按时间记录 `recall_facts` / `set_db` / `set_position` / `ask_root_agent` 调用及返回，含返回卡片快照，结果卡的读取内容取其 `result`）、`edges`（该 agent 查询结束时的入边 `[key, db]`），以及该 agent 所有 `text -> agent` 入边的权重审计字段：`textEdgeCount`、`textWeightSum`（`Σ 10^(db/10)`，目标 1）、`textTotalDb`（`10*log10(textWeightSum)`，目标 0 dB）、`textWeightWithinTarget`。`GET /api/query-logs?limit=50&agentId=<id>` 可读取，并带 `recycled` / `recycledAt` 标记该日志是否已回收；`POST /api/query-logs/:id/apply-db` 会从 `answer` 自动识别被引用的 text/agent 卡（也支持显式 `references:[cardId]`），按引用来源类型（text / agent）把被引用卡设为强参考组、其余同类型已挂卡保持原相对权重，再把该 agent 对应类型的入边按线性功率归一化到 `Σ 10^(db/10) = 1`（总 0 dB；边值允许小数 dB），并创建缺失的被引用边；同时在 JSONL 追加一条 `kind: "apply_db"` 审计记录（不改写原查询记录）。这就是日志回收流程：画布维护 Agent 通过 `GET /api/query-logs?limit=50` 找待回收日志，再 `POST /api/query-logs/:id/apply-db` 回收，并复核该 Agent 入度 ≤9 与权重和 1。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/health` | 存活与图统计 |
| `GET` | `/api/state` | 读取当前图 |
| `GET` | `/api/query-logs` | 查询轨迹日志（`?limit=50&agentId=`） |
| `POST` | `/api/query-logs/:id/apply-db` | 把日志中答案引用的 text/agent 卡按来源类型归一化为权重组（`Σ 10^(db/10)=1`，可选 `references`） |
| `POST` | `/api/ask` | 向 root agent 提问（`{question}`；system prompt 在前 + 问题拼接，返回 `rootAgentId`/`result`/`graph`/`stats`） |
| `POST` | `/api/sync` | 画布写入统一 DB |
| `POST` | `/mcp` | MCP JSON-RPC 2.0（`recall_facts`、`set_db`、`set_position`、`ask_root_agent`） |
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

- 只支持本机部署：`npm run dev`，或 `npm start` 服务 GitHub Actions 构建的 `dist` artifact。所有前端构建只在 CI 执行（本机不跑 `npm run build`）：push 后等 CI 成功，运行 `gh run download <run-id> -n dist -D /tmp/dist-download && rm -rf dist && cp -a /tmp/dist-download dist`（或 `gh run download --name dist`），再 `npm start`。Agent 执行需要本机 pi-runner 在 `DECKFLOW_PI_RUNNER_URL`（默认 `http://127.0.0.1:4000`）运行。
- GitHub Pages 是纯静态托管，无法运行 SQLite、响应 MCP/HTTP 请求或调用 pi-runner，因此不提供 Pages 部署。