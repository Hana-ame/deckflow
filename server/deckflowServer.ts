import express from 'express';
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
}

const MCP_TOOLS = [
  {
    name: 'recall_facts',
    description:
      '按指定 agent + dBm 调取画布上的其他 text/agent 卡，并把这些卡到该 agent 的连线 dBm 写成该值；0 dBm 召回 1 张，-10 召回 3 张，-20 召回 5 张…',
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
      '修改画布上一条已有连线的 dBm（写回统一 DB）；key 是二元数组 [src, dst]。dBm 可反复修改，范围 0 ~ -60，自动按 10 对齐。',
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
      return { ...result, graph: undefined };
    }

    if (name === 'set_dbm') {
      const current = targetDb.readGraph();
      const result = setEdgeDbm(current, {
        key: args.key,
        dbm: args.dbm,
      });
      targetDb.writeGraph(result.graph);
      return {
        key: result.key,
        dbm: result.edge.dbm,
        changed: result.changed,
      };
    }

    throw new Error(`Unknown MCP tool: ${name}`);
  }

  function createContext(targetDb: DeckFlowDb) {
    return {
      mcpCall: async (toolName: string, args?: Record<string, unknown>) =>
        callTool(targetDb, toolName, args ?? {}),
    };
  }

  app.get('/api/state', (_req, res) => {
    const graph = db.readGraph();
    res.json({ ok: true, graph, stats: graphStats(graph) });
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

  // pi-runner compatible function execution surface:
  // POST /fn/:folder/:name with a module exporting { main, testCases }.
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

    try {
      const input =
        req.body?.input && typeof req.body.input === 'object' ? req.body.input : {};
      delete requireFromHere.cache[fnPath];
      const fnModule = requireFromHere(fnPath) as {
        main?: (input: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown> | unknown;
        testCases?: unknown[];
      };
      if (typeof fnModule.main !== 'function' || !Array.isArray(fnModule.testCases)) {
        throw new Error('Function must export { main, testCases } (pi-runner contract)');
      }

      const result = await fnModule.main(input, createContext(db));
      const resultRecord =
        result && typeof result === 'object'
          ? (result as Record<string, unknown>)
          : {};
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
      const graph = db.readGraph();
      res.json({ ok: true, result: resultRecord, graph, stats: graphStats(graph) });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error) });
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
        try {
          const result = await fnModule.main(
            testCase.input ?? {},
            createContext(testDb)
          );
          results.push({ name: testCase.name ?? 'unnamed', ok: true, result });
        } finally {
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