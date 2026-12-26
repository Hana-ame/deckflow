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
  /** Mutable connection strength; agents can change it per edge. */
  dbm: number;
}

export interface FieldGraph {
  version: 1;
  nodes: FieldNode[];
  edges: FieldEdge[];
}

export interface DbmInfo {
  dbm: number;
  /** Number of 10 dB steps below 0 dBm */
  k: number;
  /** Maximum recalled fact boxes */
  recallLimit: number;
  /** Allowed fact-chain hop depth */
  hops: number;
  /** Maximum incoming edges per agent / outgoing edges per text */
  degreeLimit: number;
}

export interface RecalledFact {
  id: string;
  text: string;
  score: number;
}

export interface DegreeEnforcement {
  graph: FieldGraph;
  insertedNodeIds: string[];
  insertedEdges: number;
  removedEdges: number;
}

export interface RecallResult {
  agentId: string;
  query: string;
  facts: RecalledFact[];
  dbm: number;
  limit: number;
  degreeLimit: number;
  addedEdges: number;
  updatedEdges: number;
  graph: FieldGraph;
  isolatedNodeIds: string[];
}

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

export function normalizeDbm(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return -10;
  const clamped = Math.max(-60, Math.min(0, n));
  return Math.floor(clamped / 10) * 10;
}

export function dbmInfo(dbmInput: unknown): DbmInfo {
  const dbm = normalizeDbm(dbmInput);
  const k = Math.max(0, Math.floor(-dbm / 10));
  return {
    dbm,
    k,
    recallLimit: 1 + 2 * k,
    hops: 1 + Math.floor(k / 2),
    degreeLimit: 2 + 2 * k,
  };
}

export function cloneGraph(graph: FieldGraph): FieldGraph {
  const edges: FieldEdge[] = [];
  for (const raw of graph.edges) {
    const edge = raw as unknown as {
      key?: unknown;
      from?: unknown;
      to?: unknown;
      dbm?: unknown;
    };
    const key =
      parseEdgeKey(edge.key) ??
      (typeof edge.from === 'string' && typeof edge.to === 'string'
        ? parseEdgeKey([edge.from, edge.to])
        : null);
    if (!key) continue;
    edges.push({ key, dbm: normalizeDbm(edge.dbm) });
  }
  return {
    version: 1,
    nodes: graph.nodes.map((node) => ({ ...node })),
    edges,
  };
}

export function createInitialGraph(): FieldGraph {
  const now = Date.now();
  const textId = 'text-seed';
  const agentId = 'agent-seed';
  const seedText =
    '事实写在这里：Agent 只通过 tools 按 dBm 强度召回它，dBm 只存在连线上。';
  const seedPrompt = '通过 tools 召回事实，简要说明这个画布。';

  return {
    version: 1,
    nodes: [
      {
        id: textId,
        type: 'text',
        x: 50,
        y: 150,
        text: seedText,
        createdAt: now,
      },
      {
        id: agentId,
        type: 'agent',
        x: 470,
        y: 120,
        model: 'pi-runner/local',
        prompt: seedPrompt,
        createdAt: now + 1,
      },
    ],
    // The latent edge is stored in the graph, but the UI never paints edges
    // until one of its endpoint nodes is hovered.
    edges: [
      {
        key: edgeKey(textId, agentId),
        dbm: -10,
      },
    ],
  };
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
    )
  );
}

function truncate(input: string, maxLength: number): string {
  const clean = input.replace(/\s+/g, ' ').trim();
  return clean.length > maxLength ? `${clean.slice(0, maxLength - 1)}…` : clean;
}

/** Lightweight offline tokenizer for fact ranking (CJK bigrams + latin words). */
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

export function rankFacts(
  graph: FieldGraph,
  query: string,
  limit: number
): RecalledFact[] {
  const queryTokens = tokenize(query);
  const texts = graph.nodes.filter((node) => node.type === 'text');

  const scored = texts.map((node, index) => {
    const raw = node.text ?? '';
    const textTokens = tokenize(raw);
    const textSet = new Set(textTokens);
    let score = 0;
    for (const token of queryTokens) {
      if (textSet.has(token)) score += token.length >= 2 ? 2 : 1;
    }
    const loweredQuery = query.trim().toLowerCase();
    if (loweredQuery.length >= 2 && raw.toLowerCase().includes(loweredQuery)) {
      score += 8;
    }
    return {
      id: node.id,
      text: raw,
      score,
      // Keep deterministic order when scores tie.
      order: index,
    };
  });

  return scored
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, Math.max(1, limit))
    .map(({ id, text, score }) => ({
      id,
      text,
      score: Number(score.toFixed(2)),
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
  dbm: number
): FieldEdge | null {
  const fromNode = graph.nodes.find((n) => n.id === from);
  const toNode = graph.nodes.find((n) => n.id === to);
  if (!fromNode || !toNode) return null;
  // Enforce the single legal direction: text -> agent.
  if (fromNode.type !== 'text' || toNode.type !== 'agent') return null;
  const existing = graph.edges.find((e) => e.key[0] === from && e.key[1] === to);
  if (existing) {
    existing.dbm = dbm;
    return null;
  }
  const edge: FieldEdge = { key: edgeKey(from, to), dbm };
  graph.edges.push(edge);
  return edge;
}

/**
 * Enforce degree limits. 0 dBm allows 2 degrees, -10 allows 4, -20 allows 6.
 * - Overflowing agent in-degree: move overflow behind a relay agent + relay fact.
 * - Overflowing text out-degree: clone a mirror fact source for overflow agents.
 */
export function enforceDegrees(
  input: FieldGraph,
  dbmInput: unknown,
  maxRounds = 14
): DegreeEnforcement {
  const graph = cloneGraph(input);
  const baseDbm = normalizeDbm(dbmInput);
  const degreeLimit = dbmInfo(baseDbm).degreeLimit;
  const insertedNodeIds: string[] = [];
  let insertedEdges = 0;
  let removedEdges = 0;

  for (let round = 0; round < maxRounds; round += 1) {
    let changed = false;

    // 1) Agent in-degree
    const agents = graph.nodes.filter((node) => node.type === 'agent');
    for (const agent of agents) {
      const incoming = graph.edges.filter((edge) => edge.key[1] === agent.id);
      if (incoming.length <= degreeLimit) continue;

      const keepCount = Math.max(0, degreeLimit - 1);
      const kept = incoming.slice(0, keepCount);
      const overflow = incoming.slice(keepCount);
      const keepKeys = new Set(kept.map((edge) => JSON.stringify(edge.key)));
      graph.edges = graph.edges.filter((edge) =>
        edge.key[1] === agent.id ? keepKeys.has(JSON.stringify(edge.key)) : true
      );
      removedEdges += overflow.length;

      const sources = overflow
        .map((edge) => graph.nodes.find((node) => node.id === edge.key[0]))
        .filter((node): node is FieldNode => Boolean(node));
      const avgX =
        sources.reduce((sum, node) => sum + node.x, 0) / Math.max(1, sources.length);
      const avgY =
        sources.reduce((sum, node) => sum + node.y, 0) / Math.max(1, sources.length);

      const relayPos = findFreePosition(graph, avgX + 150, avgY + 170);
      const relayAgent: FieldNode = {
        id: makeId('agent-relay'),
        type: 'agent',
        x: relayPos.x,
        y: relayPos.y,
        model: 'relay/isolate',
        prompt: `隔离中继：汇总 ${overflow.length} 条事实。`,
        createdAt: Date.now(),
      };
      graph.nodes.push(relayAgent);
      insertedNodeIds.push(relayAgent.id);

      for (const edge of overflow) {
        const created = pushEdge(graph, edge.key[0], relayAgent.id, edge.dbm);
        if (created) insertedEdges += 1;
      }

      const relayTextPos = findFreePosition(
        graph,
        relayAgent.x - 420,
        relayAgent.y + 20
      );
      const relayText: FieldNode = {
        id: makeId('text-relay'),
        type: 'text',
        x: relayTextPos.x,
        y: relayTextPos.y,
        text: `隔离中继事实源（汇总 ${overflow.length} 条输入）：\n${sources
          .map((node) => `· ${truncate(node.text ?? '', 78)}`)
          .join('\n')}`,
        createdAt: Date.now() + 1,
      };
      graph.nodes.push(relayText);
      insertedNodeIds.push(relayText.id);
      const bridge = pushEdge(
        graph,
        relayText.id,
        agent.id,
        baseDbm
      );
      if (bridge) insertedEdges += 1;

      changed = true;
      break;
    }
    if (changed) continue;

    // 2) Text out-degree
    const texts = graph.nodes.filter((node) => node.type === 'text');
    for (const text of texts) {
      const outgoing = graph.edges.filter((edge) => edge.key[0] === text.id);
      if (outgoing.length <= degreeLimit) continue;

      const keepCount = Math.max(0, degreeLimit - 1);
      const kept = outgoing.slice(0, keepCount);
      const overflow = outgoing.slice(keepCount);
      const keepKeys = new Set(kept.map((edge) => JSON.stringify(edge.key)));
      graph.edges = graph.edges.filter((edge) =>
        edge.key[0] === text.id ? keepKeys.has(JSON.stringify(edge.key)) : true
      );
      removedEdges += overflow.length;

      const targetNodes = overflow
        .map((edge) => graph.nodes.find((node) => node.id === edge.key[1]))
        .filter((node): node is FieldNode => Boolean(node));
      const avgX =
        targetNodes.reduce((sum, node) => sum + node.x, 0) /
        Math.max(1, targetNodes.length);
      const avgY =
        targetNodes.reduce((sum, node) => sum + node.y, 0) /
        Math.max(1, targetNodes.length);
      const mirrorPos = findFreePosition(graph, (text.x + avgX) / 2, avgY + 140);
      const mirror: FieldNode = {
        id: makeId('text-mirror'),
        type: 'text',
        x: mirrorPos.x,
        y: mirrorPos.y,
        text: text.text,
        createdAt: Date.now(),
      };
      graph.nodes.push(mirror);
      insertedNodeIds.push(mirror.id);

      for (const edge of overflow) {
        const created = pushEdge(graph, mirror.id, edge.key[1], edge.dbm);
        if (created) insertedEdges += 1;
      }
      changed = true;
      break;
    }

    if (!changed) break;
  }

  return { graph, insertedNodeIds, insertedEdges, removedEdges };
}

export function recallFacts(
  input: FieldGraph,
  args: { agentId: string; query?: string; dbm?: number }
): RecallResult {
  const dbm = normalizeDbm(args.dbm);
  const info = dbmInfo(dbm);
  const graph = cloneGraph(input);
  const agent = graph.nodes.find(
    (node) => node.id === args.agentId && node.type === 'agent'
  );
  if (!agent) {
    throw new Error(`Agent not found: ${args.agentId}`);
  }

  // dBm only lives on edges (key = [src, dst]), never on the agent node.
  const facts = rankFacts(graph, args.query ?? agent.prompt ?? '', info.recallLimit);
  let addedEdges = 0;
  let updatedEdges = 0;
  for (const fact of facts) {
    const existing = graph.edges.find(
      (edge) => edge.key[0] === fact.id && edge.key[1] === agent.id
    );
    if (existing) {
      if (existing.dbm !== dbm) {
        existing.dbm = dbm;
        updatedEdges += 1;
      }
      continue;
    }
    const created = pushEdge(graph, fact.id, agent.id, dbm);
    if (created) addedEdges += 1;
  }

  const enforced = enforceDegrees(graph, dbm);
  return {
    agentId: agent.id,
    query: args.query ?? agent.prompt ?? '',
    facts,
    dbm,
    limit: info.recallLimit,
    degreeLimit: info.degreeLimit,
    addedEdges,
    updatedEdges,
    graph: enforced.graph,
    isolatedNodeIds: enforced.insertedNodeIds,
  };
}

/**
 * Agent-editable connection strength. Locate one edge by its `[src, dst]` key
 * (or explicit src/dst) and overwrite its dBm in the graph.
 */
export function setEdgeDbm(
  input: FieldGraph,
  args: {
    key?: unknown;
    src?: string;
    dst?: string;
    from?: string;
    to?: string;
    dbm: unknown;
  }
): {
  graph: FieldGraph;
  key: EdgeKey;
  edge: FieldEdge;
  previousDbm: number;
  changed: boolean;
} {
  if (args.dbm === undefined || args.dbm === null || args.dbm === '') {
    throw new Error('dbm is required');
  }
  const src = args.src ?? args.from;
  const dst = args.dst ?? args.to;
  const explicitKey = parseEdgeKey(args.key);
  const requestedKey =
    explicitKey ?? (src && dst ? edgeKey(src, dst) : null);
  if (!requestedKey) {
    throw new Error('edge key [src, dst] or src + dst is required');
  }

  const graph = cloneGraph(input);
  const edge = graph.edges.find(
    (item) => item.key[0] === requestedKey[0] && item.key[1] === requestedKey[1]
  );
  if (!edge) {
    throw new Error(`Edge not found for key: ${JSON.stringify(requestedKey)}`);
  }
  const dbm = normalizeDbm(args.dbm);
  const previousDbm = edge.dbm;
  edge.dbm = dbm;
  return {
    graph,
    key: edge.key,
    edge,
    previousDbm,
    changed: previousDbm !== dbm,
  };
}

export function upsertFact(
  input: FieldGraph,
  args: { text: string; sourceAgentId?: string; dbm?: number }
): {
  graph: FieldGraph;
  node: FieldNode;
  edgeAdded: boolean;
  isolatedNodeIds: string[];
} {
  const graph = cloneGraph(input);
  const dbm = normalizeDbm(args.dbm);
  const source = args.sourceAgentId
    ? graph.nodes.find((node) => node.id === args.sourceAgentId)
    : undefined;
  const references = graph.nodes.filter((node) => node.type === 'text');
  const anchor = references[references.length - 1];
  const pos = findFreePosition(
    graph,
    (source?.x ?? anchor?.x ?? 100) - (source ? 400 : 20),
    (source?.y ?? anchor?.y ?? 190) + 210
  );
  const node: FieldNode = {
    id: makeId('text'),
    type: 'text',
    x: pos.x,
    y: pos.y,
    text: args.text.trim() || '（空事实）',
    createdAt: Date.now(),
  };
  graph.nodes.push(node);

  let edgeAdded = false;
  if (source && source.type === 'agent') {
    const created = pushEdge(graph, node.id, source.id, dbm);
    if (created) edgeAdded = true;
  }
  const enforced = enforceDegrees(graph, dbm);
  return {
    graph: enforced.graph,
    node,
    edgeAdded,
    isolatedNodeIds: enforced.insertedNodeIds,
  };
}

/**
 * Agent output is a new fact box: append the answer as a plain text node
 * (no special type/origin, no edge yet) placed below the producing agent.
 * Later agent runs can recall it through tools like any other text.
 */
export function appendAgentResultFact(
  input: FieldGraph,
  args: { agentId: string; text: string }
): { graph: FieldGraph; node: FieldNode } {
  const graph = cloneGraph(input);
  const agent = graph.nodes.find((node) => node.id === args.agentId);
  const text = String(args.text ?? '').trim() || '（空结果）';
  const pos = findFreePosition(
    graph,
    agent?.x ?? 610,
    (agent?.y ?? 120) + 260
  );
  const node: FieldNode = {
    id: makeId('text-result'),
    type: 'text',
    x: pos.x,
    y: pos.y,
    text,
    createdAt: Date.now(),
  };
  graph.nodes.push(node);
  return { graph, node };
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
      : { model: 'pi-runner/local', prompt: '通过 tools 召回事实并回答。' }),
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