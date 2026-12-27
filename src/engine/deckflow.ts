/**
 * DeckFlow shared graph model and rules.
 * The exact same module is imported by the canvas UI and the Node server.
 */

export type FieldNodeType = 'text' | 'agent';

export interface FieldNode {
  id: string;
  type: FieldNodeType;
  x: number;
  y: number;
  /** Text content (text nodes only) */
  text?: string;
  /** Latest single-round answer (agent nodes only); other agents read this like a text card. */
  result?: string;
  /** pi-runner method/model (agent nodes only) */
  model?: string;
  /** Single-round prompt (agent nodes only) */
  prompt?: string;
  createdAt: number;
}

export type EdgeKey = [string, string];

export interface FieldEdge {
  /** Canonical edge key = [src, dst]. */
  key: EdgeKey;
  /** Connection strength in dB. */
  db: number;
}

export interface FieldGraph {
  version: 1;
  nodes: FieldNode[];
  edges: FieldEdge[];
}

export interface DbInfo {
  db: number;
  /** Number of 10 dB steps below 0 dB */
  k: number;
  /** Maximum recalled cards */
  limit: number;
}

export interface RecalledFact {
  id: string;
  type: FieldNodeType;
  text: string;
  score: number;
}

export interface RecallResult {
  agentId: string;
  facts: RecalledFact[];
  db: number;
  limit: number;
  addedEdges: number;
  updatedEdges: number;
  removedEdges: number;
  graph: FieldGraph;
}

/** Hard cap so one agent cannot accumulate an exploded fan-in. */
export const MAX_RECALL_LIMIT = 9;

let idCounter = 0;
export function makeId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}`;
}

/** Connection key: [src, dst]. */
export function edgeKey(from: string, to: string): EdgeKey {
  return [from, to];
}

export function parseEdgeKey(value: unknown): EdgeKey | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const from = typeof value[0] === 'string' ? value[0].trim() : '';
  const to = typeof value[1] === 'string' ? value[1].trim() : '';
  return from && to ? [from, to] : null;
}

export function normalizeRecallDb(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return -10;
  const clamped = Math.max(-200, Math.min(0, n));
  return Math.floor(clamped / 10) * 10;
}

/** Edge weights are log-space dB values: allow fractional dB and keep 6 decimals. */
export function normalizeEdgeDb(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return -10;
  const clamped = Math.max(-200, Math.min(0, n));
  return Math.round(clamped * 1e6) / 1e6;
}

export function dbInfo(dbInput: unknown): DbInfo {
  const db = normalizeRecallDb(dbInput);
  const k = Math.max(0, Math.floor(-db / 10));
  return { db, k, limit: Math.min(1 + 2 * k, MAX_RECALL_LIMIT) };
}

export function cloneGraph(graph: FieldGraph): FieldGraph {
  const edgeMap = new Map<string, FieldEdge>();
  for (const edge of graph.edges) {
    const from = edge.key[0];
    const to = edge.key[1];
    edgeMap.set(`${from}\u0000${to}`, {
      key: edgeKey(from, to),
      db: normalizeEdgeDb(edge.db),
    });
  }
  return {
    version: 1,
    nodes: graph.nodes.map((node) => ({ ...node })),
    edges: [...edgeMap.values()],
  };
}

const HIDDEN_BRAND_PATTERN = /(?:deckflow|flowdeck|sourcefield)/gi;

/** Display-safe text: the webpage never shows the hidden product names. */
export function hideHiddenBrand(text: string): string {
  return String(text ?? '')
    .replace(/(?:deckflow|flowdeck|sourcefield)\s*(?=[\u3400-\u9fff])/gi, '本画布')
    .replace(HIDDEN_BRAND_PATTERN, '本画布');
}

export function createInitialGraph(): FieldGraph {
  const now = Date.now();
  const textId = 'text-seed';
  const agentId = 'agent-seed';

  return {
    version: 1,
    nodes: [
      {
        id: textId,
        type: 'text',
        x: 50,
        y: 40,
        text: '卡片只有两种：文本卡只存文字；Agent 卡保存模型、Prompt、执行按钮和最近一次结果。',
        createdAt: now,
      },
      {
        id: agentId,
        type: 'agent',
        x: 820,
        y: 150,
        model: 'sensenova/sensenova-6.8-flash-lite',
        prompt: '先用 recall_facts 召回画布上的说明卡片，再简要介绍这个画布的规则和用法。',
        createdAt: now + 1,
      },
      {
        id: 'text-self-canvas',
        type: 'text',
        x: 420,
        y: 40,
        text: '拖卡片移动；拖空白处平移画布；滚轮缩放；悬停卡片高亮相关卡片和连线 dB。修改即时写库，不提供撤销。',
        createdAt: now + 2,
      },
      {
        id: 'text-self-agent',
        type: 'text',
        x: 50,
        y: 190,
        text: 'Agent 单轮执行，默认模型 sensenova/sensenova-6.8-flash-lite；基础工具 read/bash/edit/write 保留，其他工具按 skill 按需加载；答案写回本 Agent 卡的结果区，其他 Agent 召回这张卡时读到的就是这次结果。',
        createdAt: now + 3,
      },
      {
        id: 'text-self-mcp',
        type: 'text',
        x: 420,
        y: 190,
        text: 'MCP 工具：recall_facts 按 agent + dB 召回其他卡片并写连线 dB；set_db 改连线 dB；set_position 改卡片坐标；ask_root_agent 向 root agent 提问（等价 HTTP POST /api/ask）。',
        createdAt: now + 4,
      },
      {
        id: 'text-self-db',
        type: 'text',
        x: 50,
        y: 340,
        text: 'dB 只在连线上：0 dB 召回 1 张，每低 10 dB 多 2 张，单 Agent 最多 9 条入边，每次召回只保留本次入边；文本卡到 Agent 的入边目标线性权重和 Σ10^(dB/10)=1（总 0 dB）。',
        createdAt: now + 5,
      },
      {
        id: 'text-self-kb',
        type: 'text',
        x: 420,
        y: 340,
        text: '整理知识库时文本卡只写知识路径和标题，越短越好；正文用 read 读取。',
        createdAt: now + 6,
      },
      {
        id: 'text-self-log',
        type: 'text',
        x: 50,
        y: 490,
        text: '画布、MCP 与 Agent 共用同一个 SQLite 数据库；每次 Agent 查询写 JSONL 轨迹日志，可按回答引用的文本卡归一化权重。',
        createdAt: now + 7,
      },
    ],
    edges: [
      {
        key: edgeKey(textId, agentId),
        db: -10,
      },
    ],
  };
}

/**
 * Root agent for external questions: explicit id "root" first, otherwise the
 * topmost (then leftmost) agent with no outgoing edge to another agent.
 * Edges are [recalled source -> caller agent], so a top-level caller never
 * appears as the source of an agent -> agent edge.
 */
export function resolveRootAgent(graph: FieldGraph): FieldNode | null {
  const agents = graph.nodes.filter((node) => node.type === 'agent');
  if (!agents.length) return null;
  const explicit = agents.find((node) => node.id === 'root');
  if (explicit) return explicit;
  const agentIds = new Set(agents.map((node) => node.id));
  const hasOutgoingAgentEdge = new Set(
    graph.edges
      .filter((edge) => agentIds.has(edge.key[0]) && agentIds.has(edge.key[1]))
      .map((edge) => edge.key[0])
  );
  const roots = agents.filter((node) => !hasOutgoingAgentEdge.has(node.id));
  const pool = roots.length ? roots : agents;
  return [...pool].sort(
    (a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id)
  )[0];
}

export function isFieldGraph(value: unknown): value is FieldGraph {
  if (!value || typeof value !== 'object') return false;
  const graph = value as Partial<FieldGraph>;
  return (
    Array.isArray(graph.nodes) &&
    Array.isArray(graph.edges) &&
    graph.nodes.every(
      (node) =>
        node &&
        typeof node === 'object' &&
        typeof (node as FieldNode).id === 'string' &&
        ((node as FieldNode).type === 'text' || (node as FieldNode).type === 'agent')
    ) &&
    graph.edges.every(
      (edge) =>
        edge &&
        typeof edge === 'object' &&
        parseEdgeKey((edge as FieldEdge).key) !== null
    )
  );
}

/** Lightweight offline tokenizer (CJK bigrams + latin words). */
export function tokenize(input: string): string[] {
  const lower = input.toLowerCase();
  const tokens = new Set<string>();

  for (const word of lower.split(/[^\p{L}\p{N}_-]+/u)) {
    if (word.length >= 2) tokens.add(word);
  }

  const cjk = lower.replace(/[^\u3400-\u9fff]+/g, '');
  if (cjk.length === 1) tokens.add(cjk);
  for (let i = 0; i < cjk.length - 1; i += 1) {
    tokens.add(cjk.slice(i, i + 2));
  }
  return [...tokens];
}

function cardText(node: FieldNode): string {
  if (node.type === 'text') return node.text ?? '';
  // An agent card is read by other agents as the result of its latest run.
  return node.result ?? '';
}

/** Rank every other text/agent card for the target agent. */
// A normalized incoming edge weight of 1 spread across the 9-edge cap gives
// each existing neighbor ~8.9 baseline points. Long text cards can match many
// incidental 2-char query tokens, so the prior must be strong enough to keep
// established neighbors from being crowded out by weak lexical hits.
const PRIOR_BASE_SCORE = 80;

export function rankFacts(
  graph: FieldGraph,
  agentId: string,
  query: string,
  limit: number
): RecalledFact[] {
  const queryTokens = tokenize(query);
  const loweredQuery = query.trim().toLowerCase();
  const candidates = graph.nodes.filter((node) => node.id !== agentId);
  const nodeType = new Map(graph.nodes.map((node) => [node.id, node.type]));
  const rawPriorByType = new Map<FieldNodeType, Map<string, number>>();
  for (const edge of graph.edges) {
    if (edge.key[1] !== agentId) continue;
    const sourceType = nodeType.get(edge.key[0]);
    if (!sourceType) continue;
    let weights = rawPriorByType.get(sourceType);
    if (!weights) {
      weights = new Map();
      rawPriorByType.set(sourceType, weights);
    }
    weights.set(edge.key[0], 10 ** (edge.db / 10));
  }
  // recall_facts writes the query dB onto every selected edge, so the raw
  // incoming weights are not guaranteed to sum to 1 while a query runs.
  // Normalize each multi-neighbor source type's relative weights before scoring
  // so equal neighbors keep their full 1/9 prior share even right after a -40 dB recall.
  const priorWeights = new Map<string, number>();
  for (const weights of rawPriorByType.values()) {
    const total = [...weights.values()].reduce((sum, weight) => sum + weight, 0);
    if (!(total > 0)) continue;
    // Normalize multi-neighbor groups so a -40 dB recall does not collapse
    // all neighbors' shared prior. Keep a lone edge at its raw dB so one weak
    // stale edge can still be replaced by a strong lexical match.
    for (const [id, weight] of weights) {
      priorWeights.set(id, weights.size > 1 ? weight / total : weight);
    }
  }

  const scored = candidates.map((node, index) => {
    const text = cardText(node);
    const haystack = text;
    const haystackTokens = new Set(tokenize(haystack));
    let lexicalScore = 0;
    for (const token of queryTokens) {
      if (haystackTokens.has(token)) lexicalScore += token.length >= 2 ? 2 : 1;
    }
    if (loweredQuery.length >= 2 && haystack.toLowerCase().includes(loweredQuery)) {
      lexicalScore += 8;
    }
    const weight = priorWeights.get(node.id) ?? 0;
    const score = lexicalScore * (1 + weight) + weight * PRIOR_BASE_SCORE;
    return {
      id: node.id,
      type: node.type,
      text,
      score,
      weight,
      order: index,
    };
  });

  return scored
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.weight - a.weight ||
        a.order - b.order
    )
    .slice(0, Math.max(1, limit))
    .map(({ id, type, text, score }) => ({
      id,
      type,
      text,
      score: Number(score.toFixed(4)),
    }));
}

function collides(graph: FieldGraph, x: number, y: number): boolean {
  return graph.nodes.some(
    (node) => Math.abs(node.x - x) < 320 && Math.abs(node.y - y) < 150
  );
}

function findFreePosition(
  graph: FieldGraph,
  desiredX: number,
  desiredY: number
): { x: number; y: number } {
  let x = Math.max(30, Math.round(desiredX));
  let y = Math.max(30, Math.round(desiredY));
  for (let attempt = 0; attempt < 40 && collides(graph, x, y); attempt += 1) {
    y += 150;
    if (y > 760) {
      y = 70;
      x += 390;
    }
  }
  return { x, y };
}

function pushEdge(
  graph: FieldGraph,
  from: string,
  to: string,
  db: number
): FieldEdge | null {
  const fromNode = graph.nodes.find((n) => n.id === from);
  const toNode = graph.nodes.find((n) => n.id === to);
  if (!fromNode || !toNode || fromNode.id === toNode.id) return null;
  // Every edge points into an agent; the source may be a text or agent card.
  if (toNode.type !== 'agent') return null;
  const existing = graph.edges.find((e) => e.key[0] === from && e.key[1] === to);
  if (existing) {
    existing.db = db;
    return null;
  }
  const edge: FieldEdge = { key: edgeKey(from, to), db };
  graph.edges.push(edge);
  return edge;
}

export function recallFacts(
  input: FieldGraph,
  args: { agentId: string; db?: number; query?: string }
): RecallResult {
  const db = normalizeRecallDb(args.db);
  const info = dbInfo(db);
  const graph = cloneGraph(input);
  const agent = graph.nodes.find(
    (node) => node.id === args.agentId && node.type === 'agent'
  );
  if (!agent) {
    throw new Error(`Agent not found: ${args.agentId}`);
  }

  const query =
    typeof args.query === 'string' && args.query.trim()
      ? args.query
      : agent.prompt ?? '';
  const facts = rankFacts(graph, agent.id, query, info.limit);
  const factIds = new Set(facts.map((fact) => fact.id));
  // Keep only this recall's incoming edges; stale edges from older recalls are removed.
  const beforeEdges = graph.edges.length;
  graph.edges = graph.edges.filter(
    (edge) => edge.key[1] !== agent.id || factIds.has(edge.key[0])
  );
  const removedEdges = beforeEdges - graph.edges.length;
  let addedEdges = 0;
  let updatedEdges = 0;
  for (const fact of facts) {
    const existing = graph.edges.find(
      (edge) => edge.key[0] === fact.id && edge.key[1] === agent.id
    );
    if (existing) {
      if (existing.db !== db) {
        existing.db = db;
        updatedEdges += 1;
      }
      continue;
    }
    const created = pushEdge(graph, fact.id, agent.id, db);
    if (created) addedEdges += 1;
  }

  return {
    agentId: agent.id,
    facts,
    db,
    limit: info.limit,
    addedEdges,
    updatedEdges,
    removedEdges,
    graph,
  };
}

/** Modify the x/y position of one node and persist it through the graph DB. */
export function setNodePosition(
  input: FieldGraph,
  args: { nodeId?: unknown; x: unknown; y: unknown }
): {
  graph: FieldGraph;
  node: FieldNode;
  previous: { x: number; y: number };
  changed: boolean;
} {
  const nodeId = typeof args.nodeId === 'string' ? args.nodeId.trim() : '';
  if (!nodeId) throw new Error('nodeId is required');
  const x = typeof args.x === 'number' ? args.x : Number(args.x);
  const y = typeof args.y === 'number' ? args.y : Number(args.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error('x and y must be finite numbers');
  }
  const graph = cloneGraph(input);
  const node = graph.nodes.find((item) => item.id === nodeId);
  if (!node) throw new Error(`Node not found: ${nodeId}`);
  const previous = { x: node.x, y: node.y };
  const changed = node.x !== x || node.y !== y;
  node.x = x;
  node.y = y;
  return { graph, node, previous, changed };
}

/** Modify the dB of one existing edge identified by its [src, dst] key. */
export function setEdgeDb(
  input: FieldGraph,
  args: { key?: unknown; db: unknown }
): {
  graph: FieldGraph;
  key: EdgeKey;
  edge: FieldEdge;
  previousDb: number;
  changed: boolean;
} {
  if (args.db === undefined || args.db === null || args.db === '') {
    throw new Error('db is required');
  }
  const requestedKey = parseEdgeKey(args.key);
  if (!requestedKey) {
    throw new Error('edge key [src, dst] is required');
  }

  const graph = cloneGraph(input);
  const edge = graph.edges.find(
    (item) => item.key[0] === requestedKey[0] && item.key[1] === requestedKey[1]
  );
  if (!edge) {
    throw new Error(`Edge not found for key: ${JSON.stringify(requestedKey)}`);
  }
  const db = normalizeEdgeDb(args.db);
  const previousDb = edge.db;
  edge.db = db;
  return {
    graph,
    key: edge.key,
    edge,
    previousDb,
    changed: previousDb !== db,
  };
}

/** Store the latest run answer on the producing agent card itself. */
export function setAgentResult(
  input: FieldGraph,
  args: { agentId: string; text: string }
): { graph: FieldGraph; node: FieldNode; previous: string | null } {
  const graph = cloneGraph(input);
  const agent = graph.nodes.find(
    (node) => node.id === args.agentId && node.type === 'agent'
  );
  if (!agent) {
    throw new Error(`Agent not found: ${args.agentId}`);
  }
  const text = String(args.text ?? '').trim() || '（空结果）';
  const previous = agent.result ?? null;
  agent.result = text;
  return { graph, node: agent, previous };
}

export function addManualNode(
  graphInput: FieldGraph,
  type: FieldNodeType
): { graph: FieldGraph; node: FieldNode } {
  const graph = cloneGraph(graphInput);
  const anchor = graph.nodes[graph.nodes.length - 1];
  const desiredX = type === 'text' ? 50 : 470;
  const pos = findFreePosition(graph, desiredX, (anchor?.y ?? 120) + 250);
  const node: FieldNode = {
    id: makeId(type),
    type,
    x: pos.x,
    y: pos.y,
    createdAt: Date.now(),
    ...(type === 'text'
      ? { text: '写一条事实…' }
      : { model: 'sensenova/sensenova-6.8-flash-lite', prompt: '通过 tools 召回事实并回答。' }),
  };
  graph.nodes.push(node);
  return { graph, node };
}

export function graphStats(graph: FieldGraph): {
  texts: number;
  agents: number;
  edges: number;
} {
  return {
    texts: graph.nodes.filter((node) => node.type === 'text').length,
    agents: graph.nodes.filter((node) => node.type === 'agent').length,
    edges: graph.edges.length,
  };
}