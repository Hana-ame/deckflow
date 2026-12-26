# DeckFlow

[![CI](https://github.com/Hana-ame/deckflow/actions/workflows/ci.yml/badge.svg)](https://github.com/Hana-ame/deckflow/actions/workflows/ci.yml)
[![Deploy Pages](https://github.com/Hana-ame/deckflow/actions/workflows/deploy-pages.yml/badge.svg)](https://github.com/Hana-ame/deckflow/actions/workflows/deploy-pages.yml)

极简事实画布：只有**文本框**和 **Agent 框**两种节点。

- 在线演示（静态页本地回退）：<https://hana-ame.github.io/deckflow/>
- 本机完整服务（含 MCP / pi-runner）：`npm run dev` → <http://127.0.0.1:3000/>

## 规则

- **文本框**：只存一条事实。
- **Agent 框**：填 pi-runner 跑法、写 Prompt、点「执行」。只跑一轮，不把事实拼进 prompt，事实全部由 tools 召回；跑完的答案追加成一个新的普通文本框。
- **连线**：默认隐藏，hover 任一框才显示有关系的框与 `text → agent` 虚线，线上标 dBm。连线 key 是二元数组 `[src, dst]`（如 `["text-seed", "agent-seed"]`）。
- **dBm**：只存在连线上，由 agent 的 tool 调用指定并可随时改（`recall_facts`、`set_dbm`）。0 dBm 最严：召回 1 条、度数上限 2；-10/-20/-30/-40 dBm 依次放宽为召回 1+2k 条、度数上限 2+2k。
- **出入度控制**：agent 入度超限自动插入隔离中继 Agent 框 + 文本事实框；文本框出度超限自动复制一个同内容文本框承接溢出边。
- **统一 DB**：画布和所有 tools 共用同一个 SQLite 文件（默认 `data/deckflow.db`，`DECKFLOW_DB_PATH` 可覆盖；测试用 `:memory:`）。
- **画布操作**：拖框顶栏移动；拖空白平移；滚轮缩放；双击空白处重新适配视图。
- **静态页**：没有后端时自动回退到浏览器本地单轮 runner + localStorage。

## 接口

MCP JSON-RPC 2.0：`POST /mcp`，工具 `recall_facts`、`set_dbm`、`upsert_fact`、`list_connections`、`get_graph`。右上角「MCP」按钮显示接口地址与两个核心工具的用法。

- 调整关系 dBm：`set_dbm({ "key": ["text-seed", "agent-seed"], "dbm": -20 })`
- Agent 卡按 dBm 获取 text 卡：`recall_facts({ "agentId": "agent-seed", "query": "可选", "dbm": -20 })`

```bash
curl -s http://127.0.0.1:3000/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"set_dbm","arguments":{"key":["text-seed","agent-seed"],"dbm":-20}}}'
```

pi-runner 兼容：`POST /fn/deckflow/agent`，函数模块 `functions/deckflow/agent.cjs` 导出 `{ main, testCases }`；`POST /fn/deckflow/agent/test` 在独立内存 DB 上跑 `testCases`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/health` | 存活与图统计 |
| `GET` | `/api/state` | 读取当前图 |
| `POST` | `/api/sync` | 画布写入统一 DB |
| `GET` | `/api/mcp/tools` | MCP 工具 Schema |
| `GET` | `/api/functions` | 已挂载函数 |
| `POST` | `/mcp` | MCP JSON-RPC 2.0 |
| `POST` | `/fn/:folder/:name` | pi-runner 函数入口 |
| `POST` | `/fn/:folder/:name/test` | 运行函数 `testCases` |

## 开发

```bash
npm install
npm run dev       # http://127.0.0.1:3000
npm run lint      # tsc --noEmit
npm test          # node:test + tsx
npm run build     # vite build
npm start         # 构建后用 Express 提供 dist + API
npm run verify    # lint + test + build
```

## 部署

- `CI`：push / PR 跑 lint、test、build 与本地服务 smoke。
- `Deploy Pages`：push main 构建静态页到 GitHub Pages；无后端时自动使用本地 runner。
- 本机完整数据库与 MCP 服务需要 `npm run dev` / `npm start`。