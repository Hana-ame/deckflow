---
name: canvas
description: Read facts from, or edit, the shared fact canvas through canvas MCP tools — recall_facts (including an agent's recall dB), set_db (edge dB), set_position (card coordinates), and ask_root_agent (ask the canvas root agent a question). Use when a task needs facts from the shared fact canvas, needs to inspect or tune recall dB edges, needs to move canvas cards, or explicitly needs to ask the root agent.
---

# Canvas MCP

The fact canvas MCP server is mounted with `exposure: deferred`, so its tools are not declared until you load them. Only load them when the current task actually needs the shared fact canvas.

1. Call `tool_search` with a query such as `fact canvas recall_facts set_db set_position ask_root_agent` to load the canvas MCP tools for the next turn.
2. Call the loaded `mcp__canvas__*` tools directly:
   - `mcp__canvas__recall_facts` — `{ agentId, db, query? }`. Use the `agentId` given in the session message. `db` is the recall threshold in dB (0 to -200, multiples of 10); choose it yourself and call again with a different `db` if needed. At most 9 facts per agent; each recall keeps only that call's incoming edges and clears older ones, so indegree stays bounded. A text card returns its text; an agent card returns the result of its latest run. `query` is optional and defaults to the current question. The dB of the final recall call that produced the conclusion is authoritative. If the user asks about the shared fact canvas itself, call `recall_facts` to read its cards before answering.
   - `mcp__canvas__set_db` — `{ key: [src, dst], db }`. Set one edge's weight in dB (0 to -200, fractional dB allowed, 6 decimals). For each agent, the normalized target for its incoming `text -> agent` edges is a linear sum of 1 (`Σ 10^(db/10) = 1`, equivalently total 0 dB). Only write dB when the task asks to modify the canvas.
   - `mcp__canvas__set_position` — `{ nodeId, x, y }`. Move a canvas node to canvas coordinates `x`, `y`.
   - `mcp__canvas__ask_root_agent` — `{ question }`. Ask the canvas root agent one question. The root is the agent with id `root`, otherwise the agent with no outgoing edge to another agent (edges are `[recalled source, caller agent]`). The request is sent as `root.prompt + "\n\n" + question` (system prompt first); this is the same operation as HTTP `POST /api/ask` with body `{"question":"..."}`. Only use it when the task explicitly asks you to query the root agent; do not call it while you are the root agent answering that same question.

Use only the tools needed for the task; leave the canvas unchanged when the task only asks a question.