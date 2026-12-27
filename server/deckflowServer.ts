import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  cloneGraph,
  graphStats,
  hideHiddenBrand,
  isFieldGraph,
  normalizeRecallDb,
  normalizeEdgeDb,
  recallFacts,
  resolveRootAgent,
  setAgentResult,
  setEdgeDb,
  setNodePosition,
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
  db: number;
  factIds: string[];
}

interface AgentRunEvent {
  at: string;
  tool: 'recall_facts' | 'set_db' | 'set_position' | 'ask_root_agent';
  arguments: Record<string, unknown>;
  returned?: number;
  factIds?: string[];
  facts?: Array<{ id: string; type: string; text: string }>;
  result?: unknown;
}

interface AgentRunState {
  startedAt: string;
  query: string;
  depth: number;
  db: number | null;
  factIds: Set<string>;
  calls: AgentRecallCall[];
  events: AgentRunEvent[];
}

interface AgentRunSummary {
  db: number | null;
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
      '按指定 agent + dB 调取画布上的其他 text/agent 卡（agent 卡读到的是它最近一次运行的结果），并把这些卡到该 agent 的连线 dB 写成该值；0 dB 召回 1 张，-10 召回 3 张，-20 召回 5 张…（每低 10 dB 多 2 张，单个 agent 最多 9 条入边；每次召回只保留本次入边，旧入边自动清掉）。',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: '目标 agent 节点 id' },
        db: {
          type: 'number',
          description: '调阅强度 dB：0 或 -10 的整数倍',
        },
        query: {
          type: 'string',
          description: '可选检索词；默认使用本轮问题',
        },
      },
      required: ['agentId', 'db'],
    },
  },
  {
    name: 'set_db',
    description:
      '修改画布上一条已有连线的 dB（写回统一 DB）；key 是二元数组 [src, dst]。dB 可反复修改，范围 0 ~ -200，允许小数（保留 6 位）。',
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
        db: { type: 'number', description: '新的 dB 值：0 ~ -200，允许小数' },
      },
      required: ['key', 'db'],
    },
  },
  {
    name: 'set_position',
    description:
      '修改画布上某个节点的坐标并写回统一 DB；画布拖动也写同一坐标（node.x / node.y）。',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'string', description: '节点 id（text 或 agent）' },
        x: { type: 'number', description: '新的 x 坐标' },
        y: { type: 'number', description: '新的 y 坐标' },
      },
      required: ['nodeId', 'x', 'y'],
    },
  },
  {
    name: 'ask_root_agent',
    description:
      '向画布的 root agent 提一个问题：root 优先取 id=root 的 agent，否则取最靠上且没有出边指向其他 agent 的 agent（边方向 [被召回源, 调用者 agent]）。把 root.prompt（system prompt）放最前、用户问题放最后统一拼接后执行一轮，返回答案与查询日志 id；等价于 HTTP POST /api/ask。',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: '用户问题' },
      },
      required: ['question'],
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
  db: number | null;
  calls: AgentRecallCall[];
  trajectory: AgentRunEvent[];
  edges: Array<{ key: [string, string]; db: number }>;
  textEdgeCount: number;
  /** Linear weight sum of all text -> agent edges: Σ 10^(db/10). Target = 1. */
  textWeightSum: number;
  /** Total of the same weights in dB: 10*log10(textWeightSum). Target = 0 dB. */
  textTotalDb: number | null;
  textWeightWithinTarget: boolean;
  error: string | null;
  /** True once an apply_db audit record recycles this query log. */
  recycled?: boolean;
  recycledAt?: string | null;
}

const TEXT_WEIGHT_TARGET = 1;
const TEXT_WEIGHT_TOLERANCE = 1e-6;

interface TextWeightMetrics {
  textEdgeCount: number;
  weightSum: number;
  totalDb: number | null;
  withinTarget: boolean;
}

function incomingWeightMetricsForType(
  graph: FieldGraph,
  agentId: string,
  sourceType: 'text' | 'agent'
): TextWeightMetrics {
  const sourceIds = new Set(
    graph.nodes.filter((node) => node.type === sourceType).map((node) => node.id)
  );
  const incoming = graph.edges.filter(
    (edge) => edge.key[1] === agentId && sourceIds.has(edge.key[0])
  );
  const weightSum = incoming.reduce((sum, edge) => sum + 10 ** (edge.db / 10), 0);
  return {
    textEdgeCount: incoming.length,
    weightSum,
    totalDb: weightSum > 0 ? 10 * Math.log10(weightSum) : null,
    withinTarget: Math.abs(weightSum - TEXT_WEIGHT_TARGET) <= TEXT_WEIGHT_TOLERANCE,
  };
}

function textIncomingWeightMetrics(
  graph: FieldGraph,
  agentId: string
): TextWeightMetrics {
  return incomingWeightMetricsForType(graph, agentId, 'text');
}

function appendJsonLine(logPath: string, record: unknown) {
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
  const auditByTarget = new Map<string, string>();
  for (const line of lines) {
    try {
      const record = JSON.parse(line) as QueryLogRecord & {
        kind?: string;
        targetQueryId?: string;
        at?: string;
      };
      if (record.kind === 'apply_db') {
        if (typeof record.targetQueryId === 'string' && record.targetQueryId) {
          auditByTarget.set(record.targetQueryId, record.at ?? '');
        }
        continue;
      }
      if (!record.id) continue;
      if (options.agentId && record.agentId !== options.agentId) continue;
      record.recycled = auditByTarget.has(record.id);
      record.recycledAt = auditByTarget.get(record.id) ?? null;
      logs.push(record);
    } catch {
      // Ignore a partially-written trailing line.
    }
  }
  return logs.slice(-options.limit).map((record) => ({
    ...record,
    recycled: auditByTarget.has(record.id),
    recycledAt: auditByTarget.get(record.id) ?? null,
  }));
}

function findQueryLog(logPath: string, id: string): QueryLogRecord | null {
  if (!fs.existsSync(logPath)) return null;
  const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const record = JSON.parse(lines[index]) as QueryLogRecord & { kind?: string };
      if (record.kind === 'apply_db') continue;
      if (record.id === id) return record;
    } catch {
      // Ignore malformed lines.
    }
  }
  return null;
}

function collectQueryLogTextFacts(
  log: QueryLogRecord,
  graph: FieldGraph
): Map<string, { type: string; text: string }> {
  const facts = new Map<string, { type: string; text: string }>();
  const put = (id: string, type: string, text: string) => {
    if (!id) return;
    const node = graph.nodes.find((item) => item.id === id);
    facts.set(id, {
      type: node?.type ?? type ?? '',
      text: node
        ? node.type === 'agent'
          ? node.result ?? ''
          : node.text ?? ''
        : text ?? '',
    });
  };
  for (const event of log.trajectory ?? []) {
    for (const fact of event.facts ?? []) put(fact.id, fact.type, fact.text);
  }
  for (const call of log.calls ?? []) {
    for (const id of call.factIds ?? []) put(id, '', '');
  }
  for (const edge of log.edges ?? []) put(edge.key?.[0] ?? '', '', '');
  return facts;
}

/** Find text/agent cards referenced in a query answer (id / path / title match). */
function detectReferencedCardIds(log: QueryLogRecord, graph: FieldGraph): string[] {
  const answer = String(log.answer ?? '').toLowerCase();
  const compactAnswer = answer.replace(/\s+/g, '');
  const matches = (candidate: string): boolean => {
    const value = candidate.trim().toLowerCase();
    if (!value) return false;
    return answer.includes(value) || compactAnswer.includes(value.replace(/\s+/g, ''));
  };
  const referenced: string[] = [];
  for (const [id, fact] of collectQueryLogTextFacts(log, graph)) {
    const node = graph.nodes.find((item) => item.id === id);
    if (!node || (node.type !== 'text' && node.type !== 'agent')) continue;
    const candidates: string[] = [];
    if (node.type === 'agent') {
      if (node.id.length >= 4) candidates.push(node.id);
      const lines = (node.result ?? fact.text ?? '')
        .split(/\r?\n/)
        .map((line) => line.replace(/\*\*/g, '').replace(/^#+\s*/, '').trim())
        .filter(Boolean);
      const first = lines[0] ?? '';
      const shortTitle = first.replace(/[（(].*$/, '').trim();
      if (first.length >= 4) candidates.push(first);
      if (shortTitle.length >= 2) candidates.push(shortTitle);
    } else {
      const text = node.text ?? fact.text ?? '';
      const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const pathLine = lines.find((line) => /^notes\//i.test(line) || /\.md$/i.test(line)) ?? '';
      const basename = pathLine.replace(/^notes\//i, '').replace(/\.md$/i, '');
      const title = lines.filter((line) => line !== pathLine).join(' ').trim();
      if (pathLine) {
        candidates.push(pathLine);
        // Short basenames like notes/a.md would otherwise match almost any answer.
        if (basename.length >= 4) candidates.push(basename);
      } else if (lines[0] && lines[0].length >= 4) {
        candidates.push(lines[0]);
        if (text.trim().length >= 8) candidates.push(text.trim());
      }
      if (title.length >= 4) candidates.push(title);
    }
    if (candidates.some(matches)) referenced.push(id);
  }
  return [...new Set(referenced)];
}

function isLocalOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname);
  } catch {
    return false;
  }
}

function resolveFunctionPath(folderInput: unknown, nameInput: unknown): string | null {
  const folder = String(folderInput ?? '');
  const name = String(nameInput ?? '');
  if (!/^[A-Za-z0-9_-]+$/.test(folder) || !/^[A-Za-z0-9_-]+$/.test(name)) {
    return null;
  }
  const fnDir = path.resolve(process.cwd(), 'functions', folder);
  const fnPath = path.resolve(fnDir, `${name}.cjs`);
  if (!fnPath.startsWith(fnDir + path.sep) || !fs.existsSync(fnPath)) return null;
  return fnPath;
}

interface ApplyDbAuditRecord {
  kind: 'apply_db';
  at: string;
  targetQueryId: string;
  agentId: string;
  references: string[];
  updates: unknown[];
  weightTarget: number;
  weightGroups: Partial<Record<'text' | 'agent', TextWeightMetrics>>;
  weightWithinTarget: boolean;
  textWeightTarget: number;
  textWeightSum: number;
  textTotalDb: number | null;
  textWeightWithinTarget: boolean;
}

export function createDeckFlowApp(options: DeckFlowAppOptions = {}) {
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.use(['/api', '/mcp', '/fn'], (req, res, next) => {
    const origin = req.headers.origin;
    if (origin && !isLocalOrigin(String(origin))) {
      res.status(403).json({ ok: false, error: 'Forbidden origin' });
      return;
    }
    next();
  });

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
  // This is how the last recall_facts dB used to reach the conclusion becomes authoritative.
  const activeAgentRuns = new Map<string, AgentRunState>();

  function syncGraph(next: unknown): FieldGraph {
    if (!isFieldGraph(next)) {
      throw new Error('Invalid FieldGraph payload');
    }
    db.writeGraph(cloneGraph(next));
    return db.readGraph();
  }

  function localBaseUrl(req: { socket: { localPort?: number | null } }): string {
    const port = Number(req.socket.localPort) || Number(process.env.PORT || 3000);
    return `http://127.0.0.1:${port}`;
  }

  function callTool(
    targetDb: DeckFlowDb,
    name: string,
    args: Record<string, unknown> = {},
    options: { callerAgentId?: string } = {}
  ) {
    if (name === 'recall_facts') {
      const agentId = String(args.agentId ?? '');
      if (!agentId) throw new Error('agentId is required');
      if (args.db === undefined || args.db === null || args.db === '') {
        throw new Error('db is required');
      }
      const current = targetDb.readGraph();
      const activeRun = activeAgentRuns.get(agentId);
      const explicitQuery = typeof args.query === 'string' ? args.query.trim() : '';
      const effectiveQuery = explicitQuery || activeRun?.query || '';
      const result = recallFacts(current, {
        agentId,
        db: normalizeRecallDb(args.db),
        ...(effectiveQuery ? { query: effectiveQuery } : {}),
      });
      targetDb.writeGraph(result.graph);

      if (activeRun) {
        const factIds = result.facts.map((fact) => fact.id);
        activeRun.db = result.db;
        activeRun.calls.push({ db: result.db, factIds });
        for (const factId of factIds) activeRun.factIds.add(factId);
        activeRun.events.push({
          at: new Date().toISOString(),
          tool: 'recall_facts',
          arguments: {
            agentId,
            db: result.db,
            ...(effectiveQuery ? { query: effectiveQuery } : {}),
          },
          returned: factIds.length,
          factIds,
          facts: result.facts.map((fact) => ({
            id: fact.id,
            type: fact.type,
            text: fact.text,
          })),
        });
      }

      return { ...result, graph: undefined };
    }

    if (name === 'set_db') {
      const current = targetDb.readGraph();
      const result = setEdgeDb(current, {
        key: args.key,
        db: args.db,
      });
      targetDb.writeGraph(result.graph);
      const targetAgentId = Array.isArray(result.key) ? String(result.key[1] ?? '') : '';
      const activeRun =
        (targetAgentId ? activeAgentRuns.get(targetAgentId) : undefined) ??
        (options.callerAgentId ? activeAgentRuns.get(options.callerAgentId) : undefined);
      if (activeRun) {
        activeRun.events.push({
          at: new Date().toISOString(),
          tool: 'set_db',
          arguments: { key: result.key, db: result.edge.db },
          result: { changed: result.changed },
        });
      }
      return {
        key: result.key,
        db: result.edge.db,
        changed: result.changed,
      };
    }

    if (name === 'set_position') {
      const current = targetDb.readGraph();
      const result = setNodePosition(current, {
        nodeId: args.nodeId,
        x: args.x,
        y: args.y,
      });
      targetDb.writeGraph(result.graph);
      const event: AgentRunEvent = {
        at: new Date().toISOString(),
        tool: 'set_position',
        arguments: {
          nodeId: result.node.id,
          x: result.node.x,
          y: result.node.y,
        },
        result: { previous: result.previous, changed: result.changed },
      };
      const callerRun = options.callerAgentId
        ? activeAgentRuns.get(options.callerAgentId)
        : undefined;
      const activeRun =
        callerRun ??
        (activeAgentRuns.size === 1 ? [...activeAgentRuns.values()][0] : undefined);
      // Only attribute to the caller (or the lone active run), never broadcast to all runs.
      if (activeRun) activeRun.events.push(event);
      return {
        nodeId: result.node.id,
        x: result.node.x,
        y: result.node.y,
        previous: result.previous,
        changed: result.changed,
      };
    }

    throw new Error(`Unknown MCP tool: ${name}`);
  }

  function createContext(targetDb: DeckFlowDb, contextOptions: ContextOptions = {}) {
    const snapshot = (agentId: string) => {
      const run = activeAgentRuns.get(agentId);
      if (!run) return { db: null, calls: [] as AgentRecallCall[] };
      return {
        db: run.db,
        calls: run.calls.map((call) => ({
          db: call.db,
          factIds: [...call.factIds],
        })),
      };
    };

    return {
      baseUrl: contextOptions.baseUrl ?? `http://127.0.0.1:${process.env.PORT || 3000}`,
      isolated: Boolean(contextOptions.isolated),
      mcpCall: async (toolName: string, args?: Record<string, unknown>) =>
        callTool(targetDb, toolName, args ?? {}),
      beginAgentRun: (agentId: string, query = '', depth = 0) => {
        activeAgentRuns.set(agentId, {
          startedAt: new Date().toISOString(),
          query,
          depth,
          db: null,
          factIds: new Set(),
          calls: [],
          events: [],
        });
      },
      getAgentRunState: (agentId: string) => snapshot(agentId),
      finalizeAgentRun: (agentId: string): AgentRunSummary => {
        const run = activeAgentRuns.get(agentId);
        activeAgentRuns.delete(agentId);
        if (!run) return { db: null, calls: [] as AgentRecallCall[], events: [] };
        if (run.db !== null) {
          // The final conclusion dB applies to every edge touched during this run.
          const graph = targetDb.readGraph();
          let changed = false;
          for (const edge of graph.edges) {
            if (
              edge.key[1] === agentId &&
              run.factIds.has(edge.key[0]) &&
              edge.db !== run.db
            ) {
              edge.db = run.db;
              changed = true;
            }
          }
          if (changed) targetDb.writeGraph(graph);
        }
        return {
          db: run.db,
          calls: run.calls.map((call) => ({
            db: call.db,
            factIds: [...call.factIds],
          })),
          events: run.events.map((event) => ({ ...event })),
        };
      },
    };
  }

  async function executeAgentFunction(
    fnPath: string,
    rawInput: unknown,
    options: { requestBaseUrl?: string; depth?: number } = {}
  ): Promise<{ status: number; body: Record<string, any> }> {
    const input =
      rawInput && typeof rawInput === 'object'
        ? (rawInput as Record<string, unknown>)
        : {};
    const inputAgentId = typeof input.agentId === 'string' ? input.agentId : '';
    const queryModel = typeof input.model === 'string' ? input.model : null;
    const queryPrompt = typeof input.prompt === 'string' ? input.prompt : '';
    const question = typeof input.question === 'string' ? input.question.trim() : '';
    const depth = options.depth ?? 0;

    if (depth > 3) {
      return {
        status: 400,
        body: { ok: false, error: 'Agent recursion depth limit exceeded (max 3)' },
      };
    }
    if (inputAgentId && activeAgentRuns.has(inputAgentId)) {
      return {
        status: 409,
        body: { ok: false, error: `Agent is already running: ${inputAgentId}` },
      };
    }

    const queryId = crypto.randomUUID();
    const startedAt = new Date();
    const startedMs = startedAt.getTime();
    let finalized: AgentRunSummary | null = null;
    let resultRecord: Record<string, unknown> = {};
    let queryError: string | null = null;

    try {
      delete requireFromHere.cache[fnPath];
      const fnModule = requireFromHere(fnPath) as {
        main?: (
          input: Record<string, unknown>,
          ctx: Record<string, unknown>
        ) => Promise<unknown> | unknown;
        testCases?: unknown[];
      };
      if (typeof fnModule.main !== 'function' || !Array.isArray(fnModule.testCases)) {
        throw new Error('Function must export { main, testCases } (pi-runner contract)');
      }

      const ctx = createContext(db, { baseUrl: options.requestBaseUrl });
      if (inputAgentId) {
        ctx.beginAgentRun(inputAgentId, question || queryPrompt, depth);
      }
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
        resultRecord.db = finalized.db;
        resultRecord.toolCalls = finalized.calls.map((call) => ({
          tool: 'recall_facts',
          arguments: {
            agentId:
              typeof resultRecord.agentId === 'string'
                ? resultRecord.agentId
                : inputAgentId,
            db: call.db,
          },
          returned: call.factIds.length,
        }));
      }
      const answer = hideHiddenBrand(
        typeof resultRecord.answer === 'string' ? resultRecord.answer : ''
      );
      if (typeof resultRecord.answer === 'string') resultRecord.answer = answer;
      const producingAgentId =
        typeof resultRecord.agentId === 'string'
          ? resultRecord.agentId
          : inputAgentId;
      // The result lives on the producing agent card; others read it like a text card.
      if (
        answer.trim() &&
        producingAgentId &&
        db
          .readGraph()
          .nodes.some(
            (node) => node.id === producingAgentId && node.type === 'agent'
          )
      ) {
        const updated = setAgentResult(db.readGraph(), {
          agentId: producingAgentId,
          text: answer,
        });
        db.writeGraph(updated.graph);
      }
      resultRecord.queryId = queryId;
      const graph = db.readGraph();
      return {
        status: 200,
        body: { ok: true, result: resultRecord, graph, stats: graphStats(graph) },
      };
    } catch (error) {
      queryError = String(error);
      return { status: 500, body: { ok: false, error: queryError } };
    } finally {
      const graph = db.readGraph();
      const loggedAgentId =
        typeof resultRecord.agentId === 'string' && resultRecord.agentId
          ? resultRecord.agentId
          : inputAgentId || null;
      const weightMetrics = loggedAgentId
        ? textIncomingWeightMetrics(graph, loggedAgentId)
        : { textEdgeCount: 0, weightSum: 0, totalDb: null, withinTarget: false };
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
        db: finalized?.db ?? null,
        calls: (finalized?.calls ?? []).map((call) => ({
          db: call.db,
          factIds: [...call.factIds],
        })),
        trajectory: (finalized?.events ?? []).map((event) => ({ ...event })),
        edges: loggedAgentId
          ? graph.edges
              .filter((edge) => edge.key[1] === loggedAgentId)
              .map((edge) => ({ key: edge.key, db: edge.db }))
          : [],
        textEdgeCount: weightMetrics.textEdgeCount,
        textWeightSum: weightMetrics.weightSum,
        textTotalDb: weightMetrics.totalDb,
        textWeightWithinTarget: weightMetrics.withinTarget,
        error: queryError,
      };
      try {
        appendJsonLine(queryLogPath, logRecord);
      } catch {
        // Logging must not turn a completed query into an HTTP failure.
      }
    }
  }

  async function askRootAgent(
    questionInput: unknown,
    options: { baseUrl?: string; callerAgentId?: string } = {}
  ): Promise<{ status: number; body: Record<string, any> }> {
    const question = typeof questionInput === 'string' ? questionInput.trim() : '';
    if (!question) {
      return { status: 400, body: { ok: false, error: 'question is required' } };
    }
    const root = resolveRootAgent(db.readGraph());
    if (!root) {
      return { status: 400, body: { ok: false, error: 'No agent card to ask' } };
    }
    if (activeAgentRuns.has(root.id)) {
      return {
        status: 409,
        body: { ok: false, error: `Root agent is already running: ${root.id}`, rootAgentId: root.id },
      };
    }
    const callerRun = options.callerAgentId
      ? activeAgentRuns.get(options.callerAgentId)
      : undefined;
    const depth = callerRun ? callerRun.depth + 1 : 0;
    if (depth > 3) {
      return {
        status: 409,
        body: { ok: false, error: 'Agent recursion depth limit exceeded (max 3)', rootAgentId: root.id },
      };
    }
    const fnPath = resolveFunctionPath('deckflow', 'agent');
    if (!fnPath) {
      return {
        status: 500,
        body: { ok: false, error: 'Agent function not found: deckflow/agent' },
      };
    }
    const rootPrompt = typeof root.prompt === 'string' ? root.prompt.trim() : '';
    const prompt = [rootPrompt, question].filter(Boolean).join('\n\n');
    const executed = await executeAgentFunction(
      fnPath,
      {
        agentId: root.id,
        model: root.model,
        prompt,
        question,
      },
      { requestBaseUrl: options.baseUrl, depth }
    );
    return {
      status: executed.status,
      body: { ...executed.body, rootAgentId: root.id, question },
    };
  }

  app.get('/api/state', (_req, res) => {
    const graph = db.readGraph();
    res.json({ ok: true, graph, stats: graphStats(graph) });
  });

  app.post('/api/ask', async (req, res) => {
    try {
      const asked = await askRootAgent(req.body?.question, {
        baseUrl: localBaseUrl(req),
      });
      res.status(asked.status).json(asked.body);
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error) });
    }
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

  // Turn one query log into normalized reference weights: referenced text/agent
  // cards become the strong group for their source type, then that type's incoming
  // edges are normalized in linear power so Σ 10^(db/10) = 1 (total 0 dB).
  app.post('/api/query-logs/:id/apply-db', (req, res) => {
    try {
      const log = findQueryLog(queryLogPath, String(req.params.id));
      if (!log) {
        res.status(404).json({ ok: false, error: `Query log not found: ${req.params.id}` });
        return;
      }
      if (!log.agentId) {
        res.status(400).json({ ok: false, error: 'Query log has no agentId' });
        return;
      }
      const graph = db.readGraph();
      const agent = graph.nodes.find(
        (node) => node.id === log.agentId && node.type === 'agent'
      );
      if (!agent) {
        res.status(400).json({ ok: false, error: `Agent not found: ${log.agentId}` });
        return;
      }

      const requestedReferences: string[] | null = Array.isArray(req.body?.references)
        ? (req.body.references as unknown[]).filter(
            (item): item is string => typeof item === 'string'
          )
        : null;
      const candidateIds: string[] =
        requestedReferences !== null
          ? [...new Set<string>(requestedReferences)]
          : detectReferencedCardIds(log, graph);
      const references: string[] = candidateIds.filter((id) => {
        const node = graph.nodes.find((item) => item.id === id);
        return Boolean(node && node.id !== agent.id);
      });
      if (!references.length) {
        res.status(400).json({
          ok: false,
          error:
            'No referenced text/agent cards found; pass references:[cardId] or use a log whose answer names a card',
        });
        return;
      }

      const next = cloneGraph(graph);
      const nodeById = new Map(next.nodes.map((node) => [node.id, node]));
      const refSet = new Set(references);
      const refTypes = new Set<'text' | 'agent'>();
      for (const ref of references) {
        const node = nodeById.get(ref);
        if (node) refTypes.add(node.type);
      }

      const updates: Array<{
        key: [string, string];
        previousDb: number | null;
        db: number;
        sourceType: 'text' | 'agent';
        created: boolean;
        changed: boolean;
        reference: boolean;
      }> = [];

      for (const sourceType of refTypes) {
        const sourceIds = new Set(
          next.nodes.filter((node) => node.type === sourceType).map((node) => node.id)
        );
        const typeRefs = references.filter(
          (id) => nodeById.get(id)?.type === sourceType
        );
        const previousBySource = new Map<string, number>();
        for (const edge of next.edges) {
          if (edge.key[1] === agent.id && sourceIds.has(edge.key[0])) {
            previousBySource.set(edge.key[0], edge.db);
          }
        }
        for (const refId of typeRefs) {
          const exists = next.edges.some(
            (edge) => edge.key[0] === refId && edge.key[1] === agent.id
          );
          if (!exists) {
            next.edges.push({ key: [refId, agent.id], db: -200 });
          }
        }
        const incomingEdges = next.edges.filter(
          (edge) => edge.key[1] === agent.id && sourceIds.has(edge.key[0])
        );
        // Referenced cards get raw weight 1; other attached cards of the same
        // source type keep their previous relative linear weight.
        const rawEntries = incomingEdges.map((edge) => ({
          edge,
          isReference: refSet.has(edge.key[0]),
          weight: refSet.has(edge.key[0]) ? 1 : 10 ** (edge.db / 10),
        }));
        const totalRaw = rawEntries.reduce((sum, entry) => sum + entry.weight, 0);
        if (!(totalRaw > 0)) {
          res.status(400).json({ ok: false, error: 'No positive edge weights to normalize' });
          return;
        }
        for (const { edge, isReference, weight } of rawEntries) {
          const hasPrevious = previousBySource.has(edge.key[0]);
          const previousDb = hasPrevious ? previousBySource.get(edge.key[0])! : null;
          const db = normalizeEdgeDb(10 * Math.log10(weight / totalRaw));
          edge.db = db;
          updates.push({
            key: [...edge.key] as [string, string],
            previousDb,
            db,
            sourceType,
            created: !hasPrevious,
            changed: previousDb !== db,
            reference: isReference,
          });
        }
      }

      const weightGroups: Partial<Record<'text' | 'agent', TextWeightMetrics>> = {};
      for (const sourceType of refTypes) {
        weightGroups[sourceType] = incomingWeightMetricsForType(next, agent.id, sourceType);
      }
      const weightWithinTarget = Object.values(weightGroups).every(
        (metrics) => Boolean(metrics?.withinTarget)
      );
      const textMetrics =
        weightGroups.text ?? incomingWeightMetricsForType(next, agent.id, 'text');
      db.writeGraph(next);
      const audit: ApplyDbAuditRecord = {
        kind: 'apply_db',
        at: new Date().toISOString(),
        targetQueryId: log.id,
        agentId: agent.id,
        references,
        updates,
        weightTarget: TEXT_WEIGHT_TARGET,
        weightGroups,
        weightWithinTarget,
        textWeightTarget: TEXT_WEIGHT_TARGET,
        textWeightSum: textMetrics.weightSum,
        textTotalDb: textMetrics.totalDb,
        textWeightWithinTarget: textMetrics.withinTarget,
      };
      try {
        appendJsonLine(queryLogPath, audit);
      } catch {
        // Audit logging must not undo the persisted DB normalization.
      }
      res.json({
        ok: true,
        queryId: log.id,
        agentId: agent.id,
        references,
        updates,
        weightTarget: TEXT_WEIGHT_TARGET,
        weightGroups,
        weightWithinTarget,
        textWeightTarget: TEXT_WEIGHT_TARGET,
        textWeightSum: textMetrics.weightSum,
        textTotalDb: textMetrics.totalDb,
        textWeightWithinTarget: textMetrics.withinTarget,
        stats: graphStats(next),
      });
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

  app.post('/mcp', async (req, res) => {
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
          serverInfo: { name: 'canvas', version: '0.3.0' },
          instructions:
            'Shared fact canvas backed by one shared SQLite DB. MCP tools: recall_facts (specify agentId + db to recall other text/agent cards; agent cards return their latest result; optional query defaults to the current question; sets recalled edge dB), set_db (change an existing [src, dst] edge dB), set_position (move a node x/y; canvas dragging writes the same DB coordinates), and ask_root_agent (ask the canvas root agent one question; HTTP equivalent POST /api/ask with {"question":"..."}). Root is the agent with id "root", otherwise the topmost agent with no outgoing edge to another agent (edges are [recalled source, caller agent]).',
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
        const callerAgentId =
          typeof req.query.agentId === 'string' ? req.query.agentId : '';
        if (params.name === 'ask_root_agent') {
          const asked = await askRootAgent(params.arguments?.question, {
            baseUrl: localBaseUrl(req),
            callerAgentId,
          });
          if (!asked.body?.ok) {
            throw new Error(
              String(asked.body?.error || `ask_root_agent failed: HTTP ${asked.status}`)
            );
          }
          const result = asked.body.result ?? {};
          const callerRun = callerAgentId
            ? activeAgentRuns.get(callerAgentId)
            : undefined;
          if (callerRun) {
            callerRun.events.push({
              at: new Date().toISOString(),
              tool: 'ask_root_agent',
              arguments: { question: asked.body.question },
              result: {
                rootAgentId: asked.body.rootAgentId ?? null,
                queryId: typeof result.queryId === 'string' ? result.queryId : null,
              },
            });
          }
          const payload = {
            ok: true,
            rootAgentId: asked.body.rootAgentId,
            question: asked.body.question,
            prompt: typeof result.prompt === 'string' ? result.prompt : null,
            result,
            stats: asked.body.stats ?? null,
          };
          res.json({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(payload) }],
              structuredContent: payload,
              isError: false,
            },
          });
          return;
        }
        const payload = callTool(db, params.name, params.arguments ?? {}, {
          callerAgentId,
        });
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
    const fnPath = resolveFunctionPath(folder, name);
    if (!fnPath) {
      res.status(404).json({ ok: false, error: `Function not found: ${folder}/${name}` });
      return;
    }
    try {
      const executed = await executeAgentFunction(fnPath, req.body?.input, {
        requestBaseUrl: localBaseUrl(req),
      });
      res.status(executed.status).json(executed.body);
    } catch (error) {
      res.status(500).json({ ok: false, error: String(error) });
    }
  });

  app.post('/fn/:folder/:name/test', async (req, res) => {
    const folder = String(req.params.folder);
    const name = String(req.params.name);
    if (!/^[A-Za-z0-9_-]+$/.test(folder) || !/^[A-Za-z0-9_-]+$/.test(name)) {
      res.status(400).json({ ok: false, error: 'Invalid function path' });
      return;
    }
    const fnPath = resolveFunctionPath(folder, name);
    if (!fnPath) {
      res.status(404).json({ ok: false, error: 'Function not found' });
      return;
    }
    try {
      delete requireFromHere.cache[fnPath];
      const fnModule = requireFromHere(fnPath) as {
        main: (
          input: Record<string, unknown>,
          ctx: Record<string, unknown>
        ) => Promise<unknown> | unknown;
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
          baseUrl: localBaseUrl(req),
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