---
name: canvas
description: Read facts from, or edit, the shared fact canvas through canvas MCP tools — recall_facts (including an agent's recall dB), set_db (edge dB), and set_position (card coordinates). Use when a task needs facts from the shared fact canvas, needs to inspect or tune recall dB edges, or needs to move canvas cards.
---

# Canvas MCP

The fact canvas MCP server is mounted with `exposure: deferred`, so its tools are not declared until you load them. Only load them when the current task actually needs the shared fact canvas.

1. Call `tool_search` with a query such as `fact canvas recall_facts set_db set_position` to load the canvas MCP tools for the next turn.
2. Call the loaded `mcp__canvas__*` tools directly:
   - `mcp__canvas__recall_facts` — `{ agentId, db }`. Use the `agentId` given in the session message. `db` is the recall threshold in dB (0 to -200, multiples of 10); choose it yourself and call again with a different `db` if needed. The dB of the final recall call that produced the conclusion is authoritative. If the user asks about the shared fact canvas itself, call `recall_facts` to read its cards before answering.
   - `mcp__canvas__set_db` — `{ key: [src, dst], db }`. Set one edge's weight in dB (0 to -200, fractional dB allowed). For each agent, the normalized target for its incoming `text -> agent` edges is a linear sum of 1 (`Σ 10^(db/10) = 1`, equivalently total 0 dB). Only write dB when the task asks to modify the canvas.
   - `mcp__canvas__set_position` — `{ nodeId, x, y }`. Move a canvas node to canvas coordinates `x`, `y`.

Use only the tools needed for the task; leave the canvas unchanged when the task only asks a question.