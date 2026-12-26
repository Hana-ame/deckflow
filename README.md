# 源场 SourceField

[![CI](https://github.com/Hana-ame/flowdeck/actions/workflows/ci.yml/badge.svg)](https://github.com/Hana-ame/flowdeck/actions/workflows/ci.yml)
[![Deploy Pages](https://github.com/Hana-ame/flowdeck/actions/workflows/deploy-pages.yml/badge.svg)](https://github.com/Hana-ame/flowdeck/actions/workflows/deploy-pages.yml)

极简事实画布（基于 `Hana-ame/flowdeck` 改造）。

- **在线演示（GitHub Pages，静态页本地回退）**：<https://hana-ame.github.io/flowdeck/>
- **本机完整服务（含 MCP / pi-runner）**：`npm run dev` → <http://127.0.0.1:3000/>

## 核心规则

- **源点（text）**：只保存一条基础事实，是 tools 可读的事实源。
- **代理点（agent）**：只填**模型**与**提示词**；每个 agent 只用该 prompt 运行一轮，不把事实拼进 prompt。
- **潜线（latent edges）**：方向固定为 `text → agent`。初始画布不显示任何连线；只有 hover 某个框时才高亮关联框并显示相关连线与强度 `dBm`。
- **dBm 强度**：`0 dBm` 最严格，`-10 / -20 / -30 / -40 dBm` 逐级放宽。

| dBm | 召回条数 | 链路跳数 | 入/出度上限 |
| --- | --- | --- | --- |
| 0 | 1 | 1 | 2 |
| -10 | 3 | 1 | 4 |
| -20 | 5 | 2 | 6 |
| -30 | 7 | 2 | 8 |
| -40 | 9 | 3 | 10 |

- **自动隔离**：
  - agent 入度超限 → 溢出边移到自动插入的隔离中继 agent + 中继事实源，再由一条新边交给原 agent。
  - text 出度超限 → 自动复制一个事实源镜像文本框承接溢出边。
- **静态页回退**：没有 Node 后端（如 GitHub Pages）时，运行按钮自动回退到浏览器本地单轮 runner，`recall_facts` 与度数隔离规则与后端一致。

## 接口

### MCP · JSON-RPC 2.0 over HTTP

`POST /mcp`，工具：`recall_facts`、`upsert_fact`、`list_connections`、`get_graph`。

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

`recall_facts` 参数：`agentId`、可选 `query`（缺省用 agent 的 prompt）、`dbm`（0 / -10 / -20 …）。  
`upsert_fact` 参数：`text`、可选 `sourceAgentId`、`dbm`。

### pi-runner 兼容函数调用

`POST /fn/sourcefield/agent`，函数模块 `functions/sourcefield/agent.cjs` 导出 `module.exports = { main, testCases }`；`main(input, ctx)` 只以 prompt 跑一轮，通过 `ctx.mcpCall('recall_facts', …)` 召回事实。`POST /fn/sourcefield/agent/test` 会逐条运行 `testCases`。

```bash
curl -s http://127.0.0.1:3000/fn/sourcefield/agent \
  -H 'Content-Type: application/json' \
  -d '{"input":{"agentId":"agent-seed","model":"pi-runner/local","prompt":"SourceField 的强度规则是什么？","dbm":-10}}'
```

### 其他 HTTP 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/health` | 存活与图统计 |
| `GET` | `/api/state` | 当前服务端图与最近一轮记录 |
| `POST` | `/api/sync` | 画布把当前 `FieldGraph` 同步给服务端（MCP 共用） |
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
npm test           # 10 项单测 + MCP/pi-runner API 测试（node:test + tsx）
npm run build      # vite build
npm start          # 构建后用 Express 提供 dist + API
npm run verify     # lint + test + build 一把梭
```

## 项目结构

```text
src/engine/sourceField.ts   唯一 FieldGraph 数据结构、dBm 映射、召回排序、自动隔离插点
src/engine/localRunner.ts   静态页浏览器本地单轮 runner（与后端函数同语义）
src/App.tsx                 极简画布 UI：text / agent 两类框、hover 显线、运行结果与 MCP 弹层
server/sourceFieldServer.ts Express middleware：MCP + /fn + 状态同步
functions/sourcefield/agent.cjs  pi-runner 契约函数（module.exports = { main, testCases }）
tests/                      node:test 单测与 API 集成测试
.github/workflows/          CI 与 GitHub Pages 部署
```