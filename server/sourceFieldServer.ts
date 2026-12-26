import express from 'express';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  cloneGraph,
  createInitialGraph,
  dbmInfo,
  enforceDegrees,
  graphStats,
  isFieldGraph,
  normalizeDbm,
  recallFacts,
  upsertFact,
} from '../src/engine/sourceField.ts';
import type { FieldGraph } from '../src/engine/sourceField.ts';

const requireFromHere = createRequire(import.meta.url);

type JsonRpcId = string | number | null;

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
}

const MCP_TOOLS = [
  {
    name: 'recall_facts',
    description:
      '按 dBm 强度为指定 agent 召回基础事实（text → agent），并写回潜线；0 dBm 最严（1 条，度数上限 2），-10/-20 dBm 逐级放宽，超度时自动插入隔离中继框。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: '目标 agent 节点 id' },
        query: { type: 'string', description: '召回查询，缺省用 agent 的 prompt' },
        dbm: {
          type: 'number',
          description: '调阅强度：0、-10、-20、-30…，默认 -10',
          default: -10,
        },
      },
      required: ['agentId'],
    },
  },
  {
    name: 'upsert_fact',
    description:
      '新增一条基础事实文本框；可指定 sourceAgentId 和 dBm 直接连到某个 agent，并执行出入度控制。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '基础事实正文' },
        sourceAgentId: { type: 'string', description: '可选：来源 agent id' },
        dbm: { type: 'number', default: -10 },
      },
      required: ['text'],
    },
  },
  {
    name: 'list_connections',
    description:
      '列出当前事实流向（text → agent）与连线强度 dBm；不传递 agentId 则列出全部。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: '可选：只看该 agent 的入边' },
      },
    },
  },
  {
    name: 'get_graph',
    description: '返回当前 SourceField 完整图数据（nodes 与 latent edges）。',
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
        from: edge.from,
        to: edge.to,
        dbm: edge.dbm,
        sourceText: (from?.text ?? '').slice(0, 120),
        targetModel: to?.model ?? '',
      };
    });
}

export function createSourceFieldApp() {
  const app = express();
  app.use(express.json({ limit: '4mb' }));

  let graph: FieldGraph = createInitialGraph();
  let lastRun: Record<string, unknown> | null = null;

  function syncGraph(next: unknown): FieldGraph {
    if (!isFieldGraph(next)) {
      throw new Error('Invalid FieldGraph payload');
    }
    graph = cloneGraph(next);
    return graph;
  }

  function callTool(name: string, args: Record<string, unknown> = {}) {
    if (name === 'recall_facts') {
      const agentId = String(args.agentId ?? '');
      const result = recallFacts(graph, {
        agentId,
        query: typeof args.query === 'string' ? args.query : undefined,
        dbm: normalizeDbm(args.dbm),
      });
      graph = result.graph;
      return {
        ...result,
        graph: undefined,
        dbmInfo: dbmInfo(result.dbm),
        connections: listConnections(graph, agentId),
      };
    }

    if (name === 'upsert_fact') {
      const text = String(args.text ?? '');
      if (!text.trim()) throw new Error('text is required');
      const result = upsertFact(graph, {
        text,
        sourceAgentId:
          typeof args.sourceAgentId === 'string' ? args.sourceAgentId : undefined,
        dbm: normalizeDbm(args.dbm),
      });
      graph = result.graph;
      return { ...result, graph: undefined };
    }

    if (name === 'list_connections') {
      return {
        connections: listConnections(
          graph,
          typeof args.agentId === 'string' ? args.agentId : undefined
        ),
        count: graph.edges.length,
      };
    }

    if (name === 'get_graph') {
      return { graph: cloneGraph(graph), stats: graphStats(graph) };
    }

    if (name === 'enforce_degrees') {
      const forced = enforceDegrees(graph, normalizeDbm(args.dbm));
      graph = forced.graph;
      return forced;
    }

    throw new Error(`Unknown MCP tool: ${name}`);
  }

  app.get('/api/state', (_req, res) => {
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
          serverInfo: { name: 'sourcefield', version: '0.1.0' },
          instructions:
            'SourceField fact canvas. Call recall_facts with dBm 0/-10/-20 to retrieve text facts for an agent. Fact edges only flow text → agent.',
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
        const payload = callTool(params.name, params.arguments ?? {});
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
      if (req.body?.graph !== undefined) {
        syncGraph(req.body.graph);
      }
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

      const ctx = {
        mcpCall: async (toolName: string, args?: Record<string, unknown>) =>
          callTool(toolName, args ?? {}),
        dbmInfo,
      };
      const result = await fnModule.main(input, ctx);
      lastRun = {
        input,
        result,
        at: Date.now(),
        function: `${folder}/${name}`,
      };
      res.json({ ok: true, result, graph, stats: graphStats(graph) });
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
        const baseline = cloneGraph(createInitialGraph());
        graph = baseline;
        const result = await fnModule.main(testCase.input ?? {}, {
          mcpCall: async (toolName: string, args?: Record<string, unknown>) =>
            callTool(toolName, args ?? {}),
          dbmInfo,
        });
        results.push({ name: testCase.name ?? 'unnamed', ok: true, result });
      }
      res.json({ ok: true, results });
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error) });
    }
  });

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'sourcefield', stats: graphStats(graph) });
  });

  return app;
}