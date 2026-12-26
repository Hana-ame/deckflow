import express from 'express';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  appendAgentResultFact,
  cloneGraph,
  dbmInfo,
  edgeKey,
  enforceDegrees,
  graphStats,
  isFieldGraph,
  normalizeDbm,
  recallFacts,
  setEdgeDbm,
  upsertFact,
} from '../src/engine/sourceField.ts';
import type { FieldGraph } from '../src/engine/sourceField.ts';
import { SourceFieldDb } from './sourceFieldDb.ts';

const requireFromHere = createRequire(import.meta.url);

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
}

export interface SourceFieldAppOptions {
  /** SQLite file path; defaults to SOURCEFIELD_DB_PATH or data/sourcefield.db. Use ':memory:' for tests. */
  dbPath?: string;
}

const MCP_TOOLS = [
  {
    name: 'recall_facts',
    description:
      `在画布统一 DB 上按 tool 调用参数 dBm 为 agent 召回基础事实（text → agent），并更新对应 src-dst 连线的 dBm；0 dBm 最严（1 条，度数上限 2），-10/-20 dBm 逐级放宽，超度时自动插入隔离中继框。连线 key = \${src}-\${dst}。`,
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: '目标 agent 节点 id' },
        query: { type: 'string', description: '召回查询，缺省用 agent 的 prompt' },
        dbm: {
          type: 'number',
          description: '由 agent 的 tool 调用自行指定、可随时修改的调阅强度：0、-10、-20、-30…，缺省 -10',
          default: -10,
        },
      },
      required: ['agentId'],
    },
  },
  {
    name: 'set_dbm',
    description:
      'agent 修改一条已有连线的 dBm（会写回画布统一 DB）。连线 key 就是 src-dst（例如 text-seed-agent-seed）；也可用 src + dst 指定。dBm 可反复修改，范围 0 ~ -60，自动按 10 对齐。',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: '连线 key = src-dst（src 与 dst 两个节点 id 直接拼接）' },
        src: { type: 'string', description: '源节点 id（可选，和 dst 一起使用）' },
        dst: { type: 'string', description: '目标节点 id（可选，和 src 一起使用）' },
        dbm: { type: 'number', description: '新的 dBm 值：0、-10、-20、-30…' },
      },
      required: ['dbm'],
    },
  },
  {
    name: 'upsert_fact',
    description:
      '在画布统一 DB 中新增基础事实文本框；可指定 sourceAgentId 和 dBm 直接连到某个 agent，并执行出入度控制。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '基础事实正文' },
        sourceAgentId: { type: 'string', description: '可选：来源 agent id' },
        dbm: { type: 'number', description: '由 tool 调用指定的 dBm', default: -10 },
      },
      required: ['text'],
    },
  },
  {
    name: 'list_connections',
    description:
      '从画布统一 DB 读取事实流向（text → agent）与连线强度 dBm；不传递 agentId 则列出全部。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: '可选：只看该 agent 的入边' },
      },
    },
  },
  {
    name: 'get_graph',
    description: '从画布统一 DB 返回当前 SourceField 完整图数据（nodes 与 latent edges）。',
    inputSchema: { type: 'object', properties: {} },
  },
];

function listConnections(graph: FieldGraph, agentId?: string) {
  return graph.edges
    .filter((edge) => !agentId || edge.to === agentId)
    .map((edge) => {
      const from = graph.nodes.find((node) => node.id === edge.from);
      const to = graph.nodes.find((node) => node.id === edge.to);
      return {
        id: edge.id,
        key: edgeKey(edge.from, edge.to),
        from: edge.from,
        to: edge.to,
        dbm: edge.dbm,
        sourceText: (from?.text ?? '').slice(0, 120),
        targetModel: to?.model ?? '',
      };
    });
}

export function createSourceFieldApp(options: SourceFieldAppOptions = {}) {
  const app = express();
  app.use(express.json({ limit: '4mb' }));

  // Canvas /api/* and every tool call below all read/write this single SQLite DB.
  const db = new SourceFieldDb(
    options.dbPath ??
      process.env.SOURCEFIELD_DB_PATH ??
      path.resolve(process.cwd(), 'data', 'sourcefield.db')
  );
  app.locals.db = db;
  app.locals.dbPath = options.dbPath ?? process.env.SOURCEFIELD_DB_PATH ?? 'data/sourcefield.db';

  let lastRun: Record<string, unknown> | null = null;

  function syncGraph(next: unknown): FieldGraph {
    if (!isFieldGraph(next)) {
      throw new Error('Invalid FieldGraph payload');
    }
    db.writeGraph(cloneGraph(next));
    return db.readGraph();
  }

  function callTool(
    targetDb: SourceFieldDb,
    name: string,
    args: Record<string, unknown> = {}
  ) {
    if (name === 'recall_facts') {
      const agentId = String(args.agentId ?? '');
      const current = targetDb.readGraph();
      const result = recallFacts(current, {
        agentId,
        query: typeof args.query === 'string' ? args.query : undefined,
        dbm: normalizeDbm(args.dbm),
      });
      targetDb.writeGraph(result.graph);
      const nextGraph = targetDb.readGraph();
      return {
        ...result,
        graph: undefined,
        dbmInfo: dbmInfo(result.dbm),
        connections: listConnections(nextGraph, agentId),
      };
    }

    if (name === 'set_dbm') {
      const current = targetDb.readGraph();
      const result = setEdgeDbm(current, {
        key: typeof args.key === 'string' ? args.key : undefined,
        src:
          typeof args.src === 'string'
            ? args.src
            : typeof args.from === 'string'
              ? args.from
              : undefined,
        dst:
          typeof args.dst === 'string'
            ? args.dst
            : typeof args.to === 'string'
              ? args.to
              : undefined,
        dbm: args.dbm,
      });
      targetDb.writeGraph(result.graph);
      const nextGraph = targetDb.readGraph();
      return {
        key: result.key,
        src: result.edge.from,
        dst: result.edge.to,
        dbm: result.edge.dbm,
        previousDbm: result.previousDbm,
        changed: result.changed,
        connections: listConnections(nextGraph),
      };
    }

    if (name === 'upsert_fact') {
      const text = String(args.text ?? '');
      if (!text.trim()) throw new Error('text is required');
      const current = targetDb.readGraph();
      const result = upsertFact(current, {
        text,
        sourceAgentId:
          typeof args.sourceAgentId === 'string' ? args.sourceAgentId : undefined,
        dbm: normalizeDbm(args.dbm),
      });
      targetDb.writeGraph(result.graph);
      return { ...result, graph: undefined };
    }

    if (name === 'list_connections') {
      const current = targetDb.readGraph();
      return {
        connections: listConnections(
          current,
          typeof args.agentId === 'string' ? args.agentId : undefined
        ),
        count: current.edges.length,
      };
    }

    if (name === 'get_graph') {
      const current = targetDb.readGraph();
      return { graph: cloneGraph(current), stats: graphStats(current) };
    }

    if (name === 'enforce_degrees') {
      const current = targetDb.readGraph();
      const forced = enforceDegrees(current, normalizeDbm(args.dbm));
      targetDb.writeGraph(forced.graph);
      return forced;
    }

    throw new Error(`Unknown MCP tool: ${name}`);
  }

  function createContext(targetDb: SourceFieldDb) {
    return {
      mcpCall: async (toolName: string, args?: Record<string, unknown>) =>
        callTool(targetDb, toolName, args ?? {}),
      dbmInfo,
    };
  }

  app.get('/api/state', (_req, res) => {
    const graph = db.readGraph();
    res.json({ ok: true, graph, stats: graphStats(graph), lastRun });
  });

  app.post('/api/sync', (req, res) => {
    try {
      const next = syncGraph(req.body?.graph);
      res.json({ ok: true, graph: next, stats: graphStats(next) });
    } catch (error) {
      res.status(400).json({ ok: false, error: String(error) });
    }
  });

  app.get('/api/mcp/tools', (_req, res) => {
    res.json({
      ok: true,
      endpoint: '/mcp',
      protocol: 'MCP JSON-RPC 2.0 over HTTP POST',
      database: 'shared canvas SQLite DB',
      tools: MCP_TOOLS,
    });
  });

  app.get('/api/functions', (_req, res) => {
    res.json({
      ok: true,
      endpoint: '/fn/:folder/:name',
      functions: [{ folder: 'sourcefield', name: 'agent', path: '/fn/sourcefield/agent' }],
    });
  });

  // Minimal Streamable-HTTP style MCP endpoint. Accepts one JSON-RPC message per POST.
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
          serverInfo: { name: 'sourcefield', version: '0.2.0' },
          instructions:
            'SourceField fact canvas backed by one shared SQLite DB. Each tool call specifies its own dBm (0 strict, -10/-20 wider). Canvas and tools read/write the same DB. Fact edges only flow text → agent.',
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
      // Agent output becomes a new fact box (text node, origin=result) in the shared DB.
      if (answer.trim() && producingAgentId) {
        const appended = appendAgentResultFact(db.readGraph(), {
          agentId: producingAgentId,
          text: answer,
          dbm: typeof resultRecord.dbm === 'number' ? resultRecord.dbm : undefined,
        });
        db.writeGraph(appended.graph);
        resultRecord.resultFactId = appended.node.id;
      }
      lastRun = {
        input,
        result: resultRecord,
        at: Date.now(),
        function: `${folder}/${name}`,
      };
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
        const testDb = new SourceFieldDb(':memory:');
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
      service: 'sourcefield',
      dbPath: app.locals.dbPath,
      stats: graphStats(graph),
    });
  });

  return app;
}