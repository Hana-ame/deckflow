# 源场 SourceField

[![CI](https://github.com/Hana-ame/flowdeck/actions/workflows/ci.yml/badge.svg)](https://github.com/Hana-ame/flowdeck/actions/workflows/ci.yml)
[![Deploy Pages](https://github.com/Hana-ame/flowdeck/actions/workflows/deploy-pages.yml/badge.svg)](https://github.com/Hana-ame/flowdeck/actions/workflows/deploy-pages.yml)

极简事实画布（基于 `Hana-ame/flowdeck` 改造）。

- **在线演示（GitHub Pages，静态页本地回退）**：<https://hana-ame.github.io/flowdeck/>
- **本机完整服务（含 MCP / pi-runner）**：`npm run dev` → <http://127.0.0.1:3000/>

## 核心规则

- **只有两种框**：
  - **文本框（text）**：保存一条事实，是 tools 可读的事实源。
  - **Agent 框（agent）**：填 pi-runner 跑法、写 prompt、点「执行」跑一轮；不把事实拼进 prompt，事实由 tools 召回。运行结果会追加成一个新的普通文本框，不是只留在 Agent 框里。
- **潜线（latent edges）**：方向固定为 `text → agent`，连线 key 就是 `src-dst`（即 `${from}-${to}`，如 `text-seed-agent-seed`）。初始画布不显示任何连线；只有 hover 某个框时才高亮关联框并显示相关连线与强度 `dBm`。
- **可变的 dBm 强度**：dBm 存在每条 `src-dst` 连线上，不在 UI 或 agent input 里选择；**由 agent 的 tool 调用自己指定、可以随时改**（`recall_facts` 按本次 dBm 更新涉及的 `src-dst` 连线；`set_dbm` 按 `key` 修改任意已有连线）。prompt 中写 `-20 dBm` / `dBm=-20` 时本地 stub agent 会把本次 tool dBm 调到该值，缺省 `-10`。`0 dBm` 最严格，`-10 / -20 / -30 / -40 dBm` 逐级放宽。

| dBm | 召回条数 | 链路跳数 | 入/出度上限 |
| --- | --- | --- | --- |
| 0 | 1 | 1 | 2 |
| -10 | 3 | 1 | 4 |
| -20 | 5 | 2 | 6 |
| -30 | 7 | 2 | 8 |
| -40 | 9 | 3 | 10 |

- **节点不分来源/类型标签**：数据层只有 `type: "text" | "agent"` 两种节点，没有 `origin` 或节点级 `dbm` 字段；初始、手动新建、自动隔离、agent 结果写出的都是同一种普通文本框/Agent 框。强度 dBm 只存在连线上。
- **agent 结果也是文本框**：agent 跑完一轮后，答案作为一个新的普通 text 框（独立节点，不自动连边）追加到画布与统一 DB，位置在生产它的 Agent 框下方；后续其他 agent 可以通过 tools 像普通事实一样召回它。接口返回值里带 `resultFactId`。
- **自动隔离**：
  - agent 入度超限 → 溢出边移到自动插入的隔离中继 agent + 中继事实源，再由一条新边交给原 agent。
  - text 出度超限 → 自动复制一个事实源镜像文本框承接溢出边。
- **统一 DB**：画布与所有 tools 调用共用同一个 SQLite 数据库（`server/sourceFieldDb.ts`，默认 `data/sourcefield.db`，可用 `SOURCEFIELD_DB_PATH` 覆盖；测试用 `:memory:`）。画布编辑经 `POST /api/sync` 写入，`/mcp` 与 `/fn` 的 tools 直接读写这份 DB，不再由调用方传整张图。
- **静态页回退**：没有 Node 后端（如 GitHub Pages）时，运行按钮自动回退到浏览器本地单轮 runner（与后端函数同语义：agent 可在 tool 调用里指定 dBm），`recall_facts` 与度数隔离规则与后端一致。

## 接口

### MCP · JSON-RPC 2.0 over HTTP

`POST /mcp`，工具：`recall_facts`、`set_dbm`、`upsert_fact`、`list_connections`、`get_graph`。

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "recall_facts",
    "arguments": { "agentId": "agent-seed", "query": "SourceField 强度规则", "dbm": -10 }
  }
}
```

`recall_facts` 参数：`agentId`、可选 `query`（缺省用 agent 的 prompt）、`dbm`（agent 的 tool 调用自己指定的强度：0 / -10 / -20 …，缺省 -10）；会更新被召回事实对应的 `src-dst` 连线 dBm。  
`set_dbm` 参数：`key`（连线 key = `src-dst`，例如 `text-seed-agent-seed`）或 `src` + `dst`，加 `dbm`（新值）；dBm 可反复修改，写回同一 DB。  
`upsert_fact` 参数：`text`、可选 `sourceAgentId`、`dbm`。  
以上工具都读写画布统一 SQLite DB；画布的 `POST /api/sync` 写入后，MCP 立刻可召回。`list_connections` 返回的每条连接含 `key`（即 `src-dst`）、`from`、`to`、`dbm`。

### pi-runner 兼容函数调用

`POST /fn/sourcefield/agent`，函数模块 `functions/sourcefield/agent.cjs` 导出 `module.exports = { main, testCases }`；`main(input, ctx)` 只以 prompt 跑一轮，通过 `ctx.mcpCall('recall_facts', …)` 召回事实，`input` 不含 `dbm`，由 agent 的 tool 调用自行指定强度（prompt 指定 dBm 可改，缺省 -10）。服务端直接从统一 DB 读图并把结果写回 DB，同时把 `result.answer` 追加为一个新的普通 text 文本框，返回 `result.resultFactId` 与更新后的 `graph`。`POST /fn/sourcefield/agent/test` 会逐条在独立内存 DB 上运行 `testCases`。

```bash
curl -s http://127.0.0.1:3000/fn/sourcefield/agent \
  -H 'Content-Type: application/json' \
  -d '{"input":{"agentId":"agent-seed","model":"pi-runner/local","prompt":"SourceField 的强度规则是什么？"}}'
```

### 其他 HTTP 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/health` | 存活与图统计 |
| `GET` | `/api/state` | 从统一 SQLite DB 读取当前图与最近一轮记录 |
| `POST` | `/api/sync` | 画布把当前 `FieldGraph` 写入统一 SQLite DB（MCP/tools 共用） |
| `GET` | `/api/mcp/tools` | MCP 工具 Schema 列表 |
| `GET` | `/api/functions` | 已挂载的 pi-runner 兼容函数 |
| `POST` | `/mcp` | MCP JSON-RPC 2.0 |
| `POST` | `/fn/:folder/:name` | pi-runner 兼容函数入口 |
| `POST` | `/fn/:folder/:name/test` | 运行函数的 `testCases` |

## 开发与验证

```bash
npm install
npm run dev        # http://127.0.0.1:3000，Vite 同进程挂载 /mcp 与 /fn
npm run lint       # tsc --noEmit
npm test           # 单测 + MCP/pi-runner/统一 DB API 测试（node:test + tsx）
npm run build      # vite build
npm start          # 构建后用 Express 提供 dist + API
npm run verify     # lint + test + build 一把梭
```

## 项目结构

```text
src/engine/sourceField.ts   唯一 FieldGraph 数据结构、dBm 映射、召回排序、自动隔离插点
src/engine/localRunner.ts   静态页浏览器本地单轮 runner（与后端函数同语义）
src/App.tsx                 极简画布 UI：text / agent 两类框、hover 显线、运行结果与 MCP 弹层
server/sourceFieldDb.ts     SQLite 统一 DB（meta/nodes/edges 表，edges.id = src-dst key，画布与 tools 共用）
server/sourceFieldServer.ts Express middleware：MCP + /fn + 统一 DB 状态同步
functions/sourcefield/agent.cjs  pi-runner 契约函数（module.exports = { main, testCases }）
tests/                      node:test 单测与 API 集成测试
.github/workflows/          CI 与 GitHub Pages 部署
```