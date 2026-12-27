import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  appendAgentResultFact,
  cloneGraph,
  graphStats,
  isFieldGraph,
  normalizeDbm,
  recallFacts,
  setEdgeDbm,
} from '../src/engine/deckflow.ts';
import type { FieldGraph } from '../src/engine/deckflow.ts';
import { DeckFlowDb } from './deckflowDb.ts';

const requireFromHere = createRequire(import.meta.url);

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
}

export interface DeckFlowAppOptions {
  /** SQLite file path; defaults to DECKFLOW_DB_PATH or data/deckflow.db. Use ':memory:' for tests. */
  dbPath?: string;
  /** JSONL query trajectory log path; defaults to DECKFLOW_QUERY_LOG_PATH or data/query-log.jsonl. */
  queryLogPath?: string;
}

interface AgentRecallCall {
  dbm: number;
  factIds: string[];
}

interface AgentRunEvent {
  at: string;
  tool: 'recall_facts' | 'set_dbm';
  arguments: Record<string, unknown>;
  returned?: number;
  factIds?: string[];
  result?: unknown;
}

interface AgentRunState {
  startedAt: string;
  dbm: number | null;
  factIds: Set<string>;
  calls: AgentRecallCall[];
  events: AgentRunEvent[];
}

interface AgentRunSummary {
  dbm: number | null;
  calls: AgentRecallCall[];
  events: AgentRunEvent[];
}

interface ContextOptions {
  baseUrl?: string;
  isolated?: boolean;
}

const MCP_TOOLS = [
  {
    name: 'recall_facts',
    description:
      '按指定 agent + dBm 调取画布上的其他 text/agent 卡，并把这些卡到该 agent 的连线 dBm 写成该值；0 dBm 召回 1 张，-10 召回 3 张，-20 召回 5 张…（范围 0 ~ -200）。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: '目标 agent 节点 id' },
        dbm: {
          type: 'number',
          description: '调阅强度 dBm：0、-10、-20、-30…',
        },
      },
      required: ['agentId', 'dbm'],
    },
  },
  {
    name: 'set_dbm',
    description:
      '修改画布上一条已有连线的 dBm（写回统一 DB）；key 是二元数组 [src, dst]。dBm 可反复修改，范围 0 ~ -200，自动按 10 对齐。',
    inputSchema: {
      type: 'object',
      properties: {
        key: {
          type: 'array',
          items: { type: 'string' },
          minItems: 2,
          maxItems: 2,
          description: '连线 key = [src, dst]（两个节点 id 的二元数组）',
        },
        dbm: { type: 'number', description: '新的 dBm 值：0、-10、-20、-30…' },
      },
      required: ['key', 'dbm'],
    },
  },
];

interface QueryLogRecord {
  id: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: 'ok' | 'error';
  agentId: string | null;
  model: string | null;
  prompt: string;
  answer: string;
  dbm: number | null;
  calls: AgentRecallCall[];
  trajectory: AgentRunEvent[];
  resultFactId: string | null;
  edges: Array<{ key: [string, string]; dbm: number }>;
  error: string | null;
}

function appendQueryLog(logPath: string, record: QueryLogRecord) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`, 'utf8');
}

function readQueryLogs(
  logPath: string,
  options: { limit: number; agentId?: string }
): QueryLogRecord[] {
  if (!fs.existsSync(logPath)) return [];
  const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean);
  const logs: QueryLogRecord[] = [];
  for (const line of lines) {
    try {
      const record = JSON.parse(line) as QueryLogRecord;
      if (options.agentId && record.agentId !== options.agentId) continue;
      logs.push(record);
    } catch {
      // Ignore a partially-written trailing line.
    }
  }
  return logs.slice(-options.limit);
}

export function createDeckFlowApp(options: DeckFlowAppOptions = {}) {
  const app = express();
  app.use(express.json({ limit: '4mb' }));

  // Canvas /api/* and every tool call below all read/write this single SQLite DB.
  const db = new DeckFlowDb(
    options.dbPath ??
      process.env.DECKFLOW_DB_PATH ??
      path.resolve(process.cwd(), 'data', 'deckflow.db')
  );
  app.locals.db = db;
  app.locals.dbPath = options.dbPath ?? process.env.DECKFLOW_DB_PATH ?? 'data/deckflow.db';
  const queryLogPath =
    options.queryLogPath ??
    process.env.DECKFLOW_QUERY_LOG_PATH ??
    path.resolve(process.cwd(), 'data', 'query-log.jsonl');
  app.locals.queryLogPath = queryLogPath;

  // Per-agent run state shared by the canvas MCP endpoint and the /fn wrapper.
  // This is how the last recall_facts dBm used to reach the conclusion becomes authoritative.
  const activeAgentRuns = new Map<string, AgentRunState>();

  function syncGraph(next: unknown): FieldGraph {
    if (!isFieldGraph(next)) {
      throw new Error('Invalid FieldGraph payload');
    }
    db.writeGraph(cloneGraph(next));
    return db.readGraph();
  }

  function callTool(
    targetDb: DeckFlowDb,
    name: string,
    args: Record<string, unknown> = {}
  ) {
    if (name === 'recall_facts') {
      const agentId = String(args.agentId ?? '');
      if (!agentId) throw new Error('agentId is required');
      if (args.dbm === undefined || args.dbm === null || args.dbm === '') {
        throw new Error('dbm is required');
      }
      const current = targetDb.readGraph();
      const result = recallFacts(current, {
        agentId,
        dbm: normalizeDbm(args.dbm),
      });
      targetDb.writeGraph(result.graph);

      const activeRun = activeAgentRuns.get(agentId);
      if (activeRun) {
        const factIds = result.facts.map((fact) => fact.id);
        activeRun.dbm = result.dbm;
        activeRun.calls.push({ dbm: result.dbm, factIds });
        for (const factId of factIds) activeRun.factIds.add(factId);
        activeRun.events.push({
          at: new Date().toISOString(),
          tool: 'recall_facts',
          arguments: { agentId, dbm: result.dbm },
          returned: factIds.length,
          factIds,
        });
      }

      return { ...result, graph: undefined };
    }

    if (name === 'set_dbm') {
      const current = targetDb.readGraph();
      const result = setEdgeDbm(current, {
        key: args.key,
        dbm: args.dbm,
      });
      targetDb.writeGraph(result.graph);
      const targetAgentId = Array.isArray(result.key) ? String(result.key[1] ?? '') : '';
      const activeRun = targetAgentId ? activeAgentRuns.get(targetAgentId) : undefined;
      if (activeRun) {
        activeRun.events.push({
          at: new Date().toISOString(),
          tool: 'set_dbm',
          arguments: { key: result.key, dbm: result.edge.dbm },
          result: { changed: result.changed },
        });
      }
      return {
        key: result.key,
        dbm: result.edge.dbm,
        changed: result.changed,
      };
    }

    throw new Error(`Unknown MCP tool: ${name}`);
  }

  function createContext(targetDb: DeckFlowDb, contextOptions: ContextOptions = {}) {
    const snapshot = (agentId: string) => {
      const run = activeAgentRuns.get(agentId);
      if (!run) return { dbm: null, calls: [] as AgentRecallCall[] };
      return {
        dbm: run.dbm,
        calls: run.calls.map((call) => ({
          dbm: call.dbm,
          factIds: [...call.factIds],
        })),
      };
    };

    return {
      baseUrl: contextOptions.baseUrl ?? `http://127.0.0.1:${process.env.PORT || 3000}`,
      isolated: Boolean(contextOptions.isolated),
      mcpCall: async (toolName: string, args?: Record<string, unknown>) =>
        callTool(targetDb, toolName, args ?? {}),
      beginAgentRun: (agentId: string) => {
        activeAgentRuns.set(agentId, {
          startedAt: new Date().toISOString(),
          dbm: null,
          factIds: new Set(),
          calls: [],
          events: [],
        });
      },
      getAgentRunState: (agentId: string) => snapshot(agentId),
      finalizeAgentRun: (agentId: string): AgentRunSummary => {
        const run = activeAgentRuns.get(agentId);
        activeAgentRuns.delete(agentId);
        if (!run) return { dbm: null, calls: [] as AgentRecallCall[], events: [] };
        if (run.dbm !== null) {
          // The final conclusion dBm applies to every edge touched during this run.
          const graph = targetDb.readGraph();
          let changed = false;
          for (const edge of graph.edges) {
            if (
              edge.key[1] === agentId &&
              run.factIds.has(edge.key[0]) &&
              edge.dbm !== run.dbm
            ) {
              edge.dbm = run.dbm;
              changed = true;
            }
          }
          if (changed) targetDb.writeGraph(graph);
        }
        return {
          dbm: run.dbm,
          calls: run.calls.map((call) => ({
            dbm: call.dbm,
            factIds: [...call.factIds],
          })),
          events: run.events.map((event) => ({ ...event })),
        };
      },
    };
  }

  app.get('/api/state', (_req, res) => {
    const graph = db.readGraph();
    res.json({ ok: true, graph, stats: graphStats(graph) });
  });

  app.get('/api/query-logs', (req, res) => {
    const rawLimit = Number(req.query.limit ?? 50);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(500, Math.max(1, Math.floor(rawLimit)))
      : 50;
    const agentId =
      typeof req.query.agentId === 'string' && req.query.agentId ? req.query.agentId : undefined;
    try {
      const logs = readQueryLogs(queryLogPath, { limit, agentId });
      res.json({ ok: true, logPath: queryLogPath, logs });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error) });
    }
  });

  app.post('/api/sync', (req, res) => {
    try {
      const next = syncGraph(req.body?.graph);
      res.json({ ok: true, graph: next, stats: graphStats(next) });
    } catch (error) {
      res.status(400).json({ ok: false, error: String(error) });
    }
  });

  // Minimal Streamable-HTTP style MCP endpoint. Accepts one JSON-RPC message per POST.
  app.get('/mcp', (_req, res) => {
    res.status(405).json({
      error: 'MCP endpoint expects POST JSON-RPC 2.0 (initialize / tools/list / tools/call)',
    });
  });

  app.post('/mcp', (req, res) => {
    const rpc = req.body as JsonRpcRequest;
    const id = rpc?.id ?? null;
    const method = rpc?.method ?? '';

    if (!rpc || rpc.jsonrpc !== '2.0' || !method) {
      res.status(400).json({
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid JSON-RPC request' },
      });
      return;
    }

    if (method.startsWith('notifications/')) {
      res.status(202).end();
      return;
    }

    if (method === 'initialize') {
      res.json({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'deckflow', version: '0.2.0' },
          instructions:
            'DeckFlow canvas backed by one shared SQLite DB. MCP tools: recall_facts (specify agentId + dbm to recall other text/agent cards and set their edge dBm) and set_dbm (change an existing [src, dst] edge dBm).',
        },
      });
      return;
    }

    if (method === 'ping') {
      res.json({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      res.json({ jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      try {
        const params = (rpc.params ?? {}) as {
          name?: string;
          arguments?: Record<string, unknown>;
        };
        if (!params.name) throw new Error('tools/call requires params.name');
        const payload = callTool(db, params.name, params.arguments ?? {});
        res.json({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            structuredContent: payload,
            isError: false,
          },
        });
      } catch (error) {
        res.json({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: String(error) }],
            isError: true,
          },
        });
      }
      return;
    }

    res.json({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  });

  // pi-runner compatible function execution surface.
  app.post('/fn/:folder/:name', async (req, res) => {
    const folder = String(req.params.folder);
    const name = String(req.params.name);
    if (!/^[A-Za-z0-9_-]+$/.test(folder) || !/^[A-Za-z0-9_-]+$/.test(name)) {
      res.status(400).json({ ok: false, error: 'Invalid function path' });
      return;
    }

    const fnDir = path.resolve(process.cwd(), 'functions', folder);
    const fnPath = path.resolve(fnDir, `${name}.cjs`);
    if (!fnPath.startsWith(fnDir + path.sep) || !fs.existsSync(fnPath)) {
      res.status(404).json({ ok: false, error: `Function not found: ${folder}/${name}` });
      return;
    }

    const queryId = crypto.randomUUID();
    const startedAt = new Date();
    const startedMs = startedAt.getTime();
    let inputAgentId = '';
    let queryModel: string | null = null;
    let queryPrompt = '';
    let finalized: AgentRunSummary | null = null;
    let resultRecord: Record<string, unknown> = {};
    let queryError: string | null = null;

    try {
      const input =
        req.body?.input && typeof req.body.input === 'object' ? req.body.input : {};
      inputAgentId = typeof input.agentId === 'string' ? input.agentId : '';
      queryModel = typeof input.model === 'string' ? input.model : null;
      queryPrompt = typeof input.prompt === 'string' ? input.prompt : '';
      delete requireFromHere.cache[fnPath];
      const fnModule = requireFromHere(fnPath) as {
        main?: (input: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown> | unknown;
        testCases?: unknown[];
      };
      if (typeof fnModule.main !== 'function' || !Array.isArray(fnModule.testCases)) {
        throw new Error('Function must export { main, testCases } (pi-runner contract)');
      }

      const baseUrl = `${req.protocol}://${req.get('host')}`;
      const ctx = createContext(db, { baseUrl });
      if (inputAgentId) ctx.beginAgentRun(inputAgentId);
      let result: unknown;
      try {
        result = await fnModule.main(input, ctx);
      } finally {
        finalized = inputAgentId ? ctx.finalizeAgentRun(inputAgentId) : null;
      }
      resultRecord =
        result && typeof result === 'object'
          ? (result as Record<string, unknown>)
          : {};
      if (finalized) {
        resultRecord.dbm = finalized.dbm;
        resultRecord.toolCalls = finalized.calls.map((call) => ({
          tool: 'recall_facts',
          arguments: {
            agentId: typeof resultRecord.agentId === 'string' ? resultRecord.agentId : inputAgentId,
            dbm: call.dbm,
          },
          returned: call.factIds.length,
        }));
      }
      const answer = typeof resultRecord.answer === 'string' ? resultRecord.answer : '';
      const producingAgentId =
        typeof resultRecord.agentId === 'string'
          ? resultRecord.agentId
          : typeof input.agentId === 'string'
            ? input.agentId
            : '';
      // Agent output becomes a plain text box in the shared DB.
      if (answer.trim() && producingAgentId) {
        const appended = appendAgentResultFact(db.readGraph(), {
          agentId: producingAgentId,
          text: answer,
        });
        db.writeGraph(appended.graph);
        resultRecord.resultFactId = appended.node.id;
      }
      resultRecord.queryId = queryId;
      const graph = db.readGraph();
      res.json({ ok: true, result: resultRecord, graph, stats: graphStats(graph) });
    } catch (error) {
      queryError = String(error);
      res.status(500).json({ ok: false, error: queryError });
    } finally {
      const graph = db.readGraph();
      const loggedAgentId =
        typeof resultRecord.agentId === 'string' && resultRecord.agentId
          ? resultRecord.agentId
          : inputAgentId || null;
      const logRecord: QueryLogRecord = {
        id: queryId,
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startedMs,
        status: queryError ? 'error' : 'ok',
        agentId: loggedAgentId,
        model: queryModel,
        prompt: queryPrompt,
        answer: typeof resultRecord.answer === 'string' ? resultRecord.answer : '',
        dbm: finalized?.dbm ?? null,
        calls: (finalized?.calls ?? []).map((call) => ({
          dbm: call.dbm,
          factIds: [...call.factIds],
        })),
        trajectory: (finalized?.events ?? []).map((event) => ({ ...event })),
        resultFactId:
          typeof resultRecord.resultFactId === 'string' ? resultRecord.resultFactId : null,
        edges: loggedAgentId
          ? graph.edges
              .filter((edge) => edge.key[1] === loggedAgentId)
              .map((edge) => ({ key: edge.key, dbm: edge.dbm }))
          : [],
        error: queryError,
      };
      try {
        appendQueryLog(queryLogPath, logRecord);
      } catch {
        // Logging must not turn a completed query into an HTTP failure.
      }
    }
  });

  app.post('/fn/:folder/:name/test', async (req, res) => {
    const folder = String(req.params.folder);
    const name = String(req.params.name);
    const fnPath = path.resolve(process.cwd(), 'functions', folder, `${name}.cjs`);
    if (!fs.existsSync(fnPath)) {
      res.status(404).json({ ok: false, error: 'Function not found' });
      return;
    }
    try {
      delete requireFromHere.cache[fnPath];
      const fnModule = requireFromHere(fnPath) as {
        main: (input: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown> | unknown;
        testCases: Array<{ name?: string; input?: Record<string, unknown> }>;
      };
      const results = [];
      for (const testCase of fnModule.testCases) {
        // testCases use isolated in-memory DBs so they never mutate the canvas DB.
        const testDb = new DeckFlowDb(':memory:');
        const testAgentId =
          testCase.input && typeof testCase.input.agentId === 'string'
            ? testCase.input.agentId
            : '';
        const testCtx = createContext(testDb, {
          baseUrl: `${req.protocol}://${req.get('host')}`,
          isolated: true,
        });
        if (testAgentId) testCtx.beginAgentRun(testAgentId);
        try {
          const result = await fnModule.main(testCase.input ?? {}, testCtx);
          results.push({ name: testCase.name ?? 'unnamed', ok: true, result });
        } finally {
          if (testAgentId) testCtx.finalizeAgentRun(testAgentId);
          testDb.close();
        }
      }
      res.json({ ok: true, results });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error) });
    }
  });

  app.get('/health', (_req, res) => {
    const graph = db.readGraph();
    res.json({
      ok: true,
      service: 'deckflow',
      dbPath: app.locals.dbPath,
      stats: graphStats(graph),
    });
  });

  return app;
}