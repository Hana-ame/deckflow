import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createInitialGraph,
  dbInfo,
  edgeKey,
  normalizeRecallDb,
  recallFacts,
  resolveRootAgent,
  setAgentResult,
  setEdgeDb,
  setNodePosition,
} from '../src/engine/deckflow.ts';
import type { FieldNode } from '../src/engine/deckflow.ts';

test('initial graph: self-knowledge text cards + one agent + one latent edge without product name', () => {
  const graph = createInitialGraph();
  assert.equal(graph.nodes.filter((node) => node.type === 'text').length, 7);
  assert.equal(graph.nodes.filter((node) => node.type === 'agent').length, 1);
  assert.equal(graph.nodes.length, 8);
  assert.equal(graph.edges.length, 1);
  assert.equal(graph.nodes.some((node) => node.id === 'text-self-mcp'), true);
  assert.equal(graph.nodes.some((node) => node.id === 'text-self-log'), true);
  assert.doesNotMatch(JSON.stringify(graph), /deckflow/i);
  const edge = graph.edges[0];
  assert.deepEqual(edge.key, edgeKey('text-seed', 'agent-seed'));
  assert.deepEqual(edge.key, ['text-seed', 'agent-seed']);
  const from = graph.nodes.find((node) => node.id === edge.key[0]);
  const to = graph.nodes.find((node) => node.id === edge.key[1]);
  assert.equal(from?.type, 'text');
  assert.equal(to?.type, 'agent');
});

test('edge key is [src, dst] and dB is mutable via setEdgeDb', () => {
  const graph = createInitialGraph();
  const key = ['text-seed', 'agent-seed'];
  const first = setEdgeDb(graph, { key, db: -20 });
  assert.deepEqual(first.key, key);
  assert.equal(first.previousDb, -10);
  assert.equal(first.changed, true);
  assert.equal(first.graph.edges[0].db, -20);
  assert.deepEqual(first.graph.edges[0].key, key);

  const second = setEdgeDb(first.graph, { key, db: 0 });
  assert.deepEqual(second.key, key);
  assert.equal(second.previousDb, -20);
  assert.equal(second.graph.edges[0].db, 0);
  const fractional = setEdgeDb(second.graph, { key, db: -4.768 });
  assert.equal(fractional.graph.edges[0].db, -4.768);
  assert.throws(
    () => setEdgeDb(second.graph, { key: ['no-such-edge', 'agent-seed'], db: -10 }),
    /Edge not found/
  );
  assert.throws(() => setEdgeDb(second.graph, { key: 'bad', db: -10 }), /edge key/);
});

test('setNodePosition changes a node coordinate and validates input', () => {
  const graph = createInitialGraph();
  const moved = setNodePosition(graph, { nodeId: 'text-seed', x: 123, y: 456 });
  assert.equal(moved.changed, true);
  assert.deepEqual(moved.previous, { x: 50, y: 40 });
  assert.equal(moved.node.x, 123);
  assert.equal(moved.node.y, 456);
  assert.throws(
    () => setNodePosition(graph, { nodeId: 'missing', x: 1, y: 2 }),
    /Node not found/
  );
  assert.throws(
    () => setNodePosition(graph, { nodeId: 'text-seed', x: 'bad', y: 2 }),
    /finite numbers/
  );
});

test('dB mapping: 0 strict, negative widens recall limit up to 9', () => {
  assert.equal(normalizeRecallDb(5), 0);
  assert.equal(normalizeRecallDb(-5), -10);
  assert.equal(normalizeRecallDb(-29), -30);
  assert.deepEqual(
    [0, -10, -20, -30, -40, -160].map((value) => dbInfo(value).limit),
    [1, 3, 5, 7, 9, 9]
  );
});

test('recall_facts picks other text/agent cards and writes their edge dB', () => {
  const graph = createInitialGraph();
  graph.nodes[1].prompt = '强度规则 另一个agent';
  const otherAgent: FieldNode = {
    id: 'agent-other',
    type: 'agent',
    x: 520,
    y: 520,
    model: 'pi-runner/local',
    prompt: '无关配置',
    result: '强度规则 另一个agent 事实召回',
    createdAt: 2,
  };
  const extraText: FieldNode = {
    id: 'text-extra',
    type: 'text',
    x: 50,
    y: 520,
    text: '强度规则 事实召回',
    createdAt: 3,
  };
  graph.nodes.push(otherAgent, extraText);

  const atMinus10 = recallFacts(graph, { agentId: 'agent-seed', db: -10 });
  assert.equal(atMinus10.limit, 3);
  assert.equal(atMinus10.facts.length, 3);
  assert.ok(atMinus10.facts.some((fact) => fact.type === 'text'));
  assert.ok(atMinus10.facts.some((fact) => fact.type === 'agent' && fact.id === 'agent-other'));
  assert.equal(
    atMinus10.facts.find((fact) => fact.id === 'agent-other')?.text,
    '强度规则 另一个agent 事实召回'
  );
  assert.ok(atMinus10.facts.every((fact) => fact.id !== 'agent-seed'));
  const agentEdge = atMinus10.graph.edges.find(
    (edge) => edge.key[0] === 'agent-other' && edge.key[1] === 'agent-seed'
  );
  assert.ok(agentEdge);
  assert.equal(agentEdge.db, -10);

  const atZero = recallFacts(graph, { agentId: 'agent-seed', db: 0 });
  assert.equal(atZero.limit, 1);
  assert.equal(atZero.facts.length, 1);
  assert.ok(atZero.graph.edges.every((edge) => edge.key[1] === 'agent-seed'));
  assert.equal(atZero.graph.edges.length, 1);
});

test('recall_facts prior weight contributes baseline score and keeps normalized neighbors over a weak text hit', () => {
  const graph = createInitialGraph();
  const target = graph.nodes.find((node) => node.id === 'agent-seed')!;
  graph.nodes = [target];
  graph.edges = [];
  for (let index = 0; index < 9; index += 1) {
    const id = `agent-prior-${index}`;
    graph.nodes.push({
      id,
      type: 'agent',
      x: index * 40,
      y: 520,
      model: 'pi-runner/local',
      prompt: '无关配置',
      result: `无关内容 ${index}`,
      createdAt: 100 + index,
    });
    graph.edges.push({ key: edgeKey(id, 'agent-seed'), db: -9.542425 });
  }
  graph.nodes.push({
    id: 'text-weak-hit',
    type: 'text',
    x: 50,
    y: 700,
    text: '规则',
    createdAt: 999,
  });

  const recalled = recallFacts(graph, {
    agentId: 'agent-seed',
    db: -40,
    query: '画布规则 维护 召回 日志',
  });
  assert.equal(recalled.facts.length, 9);
  assert.ok(recalled.facts.every((fact) => fact.type === 'agent'));
  assert.equal(recalled.facts.some((fact) => fact.id === 'text-weak-hit'), false);
  assert.ok(recalled.facts.every((fact) => fact.id.startsWith('agent-prior-')));
});

test('recall_facts keeps all 9 normalized agent neighbors when a long text matches 4 query tokens', () => {
  const graph = createInitialGraph();
  const target = graph.nodes.find((node) => node.id === 'agent-seed')!;
  graph.nodes = [target];
  graph.edges = [];
  for (let index = 0; index < 9; index += 1) {
    const id = `agent-prior-${index}`;
    graph.nodes.push({
      id,
      type: 'agent',
      x: index * 40,
      y: 520,
      model: 'pi-runner/local',
      prompt: '无关配置',
      result: index === 0 ? '杂项入口' : `无关内容 ${index}`,
      createdAt: 100 + index,
    });
    graph.edges.push({ key: edgeKey(id, 'agent-seed'), db: -9.542425 });
  }
  graph.nodes.push({
    id: 'text-long-hit',
    type: 'text',
    x: 50,
    y: 700,
    text: 'alpha beta gamma delta',
    createdAt: 999,
  });

  const recalled = recallFacts(graph, {
    agentId: 'agent-seed',
    db: -40,
    query: 'alpha beta gamma delta epsilon 杂项',
  });
  assert.equal(recalled.facts.length, 9);
  assert.ok(recalled.facts.every((fact) => fact.type === 'agent'));
  assert.equal(recalled.facts.some((fact) => fact.id === 'text-long-hit'), false);
  assert.ok(recalled.facts.every((fact) => fact.id.startsWith('agent-prior-')));
});

test('recall_facts keeps all 9 agent neighbors after unnormalized -40 dB recall and many text hits', () => {
  const graph = createInitialGraph();
  const target = graph.nodes.find((node) => node.id === 'agent-seed')!;
  graph.nodes = [target];
  graph.edges = [];
  for (let index = 0; index < 9; index += 1) {
    const id = `agent-prior-${index}`;
    graph.nodes.push({
      id,
      type: 'agent',
      x: index * 40,
      y: 520,
      model: 'pi-runner/local',
      prompt: '无关配置',
      result: index === 0 ? '杂项入口' : `无关内容 ${index}`,
      createdAt: 100 + index,
    });
    // recall_facts writes the query dB (-40) to every selected edge.
    graph.edges.push({ key: edgeKey(id, 'agent-seed'), db: -40 });
  }
  for (let index = 0; index < 12; index += 1) {
    graph.nodes.push({
      id: `text-long-hit-${index}`,
      type: 'text',
      x: 50 + index * 20,
      y: 700,
      text: `alpha beta gamma delta text-${index}`,
      createdAt: 900 + index,
    });
  }

  const recalled = recallFacts(graph, {
    agentId: 'agent-seed',
    db: -40,
    query: 'alpha beta gamma delta epsilon 杂项',
  });
  assert.equal(recalled.facts.length, 9);
  assert.ok(recalled.facts.every((fact) => fact.type === 'agent'));
  assert.ok(recalled.facts.every((fact) => fact.id.startsWith('agent-prior-')));
});

test('recall caps incoming edges at 9 and replaces stale incoming edges', () => {
  const graph = createInitialGraph();
  for (let index = 0; index < 14; index += 1) {
    graph.nodes.push({
      id: `text-many-${index}`,
      type: 'text',
      x: index * 40,
      y: 600,
      text: `批量事实 ${index}`,
      createdAt: 100 + index,
    });
  }
  graph.nodes.find((node) => node.id === 'agent-seed')!.prompt = '批量事实';
  const recalled = recallFacts(graph, { agentId: 'agent-seed', db: -160 });
  assert.equal(recalled.facts.length, 9);
  const incoming = recalled.graph.edges.filter((edge) => edge.key[1] === 'agent-seed');
  assert.equal(incoming.length, 9);
  assert.ok(incoming.every((edge) => edge.db === -160));
  assert.equal(recalled.removedEdges, 1);

  const narrowed = recallFacts(recalled.graph, {
    agentId: 'agent-seed',
    db: -10,
    query: '批量事实 1',
  });
  const afterNarrow = narrowed.graph.edges.filter((edge) => edge.key[1] === 'agent-seed');
  assert.equal(afterNarrow.length, 3);
  assert.ok(afterNarrow.every((edge) => edge.db === -10));
  assert.ok(narrowed.removedEdges >= 6);
});

test('agent-to-agent edges can have their dB changed later', () => {
  const graph = createInitialGraph();
  graph.nodes.find((node) => node.id === 'agent-seed')!.prompt =
    '测试中继 agent 卡片 唯一暗号';
  graph.nodes.push({
    id: 'agent-other',
    type: 'agent',
    x: 520,
    y: 520,
    model: 'pi-runner/local',
    prompt: '无关配置',
    result: '测试中继 agent 卡片 唯一暗号',
    createdAt: 2,
  });
  const recalled = recallFacts(graph, { agentId: 'agent-seed', db: 0 });
  const key = ['agent-other', 'agent-seed'];
  const changed = setEdgeDb(recalled.graph, { key, db: -30 });
  assert.deepEqual(changed.key, key);
  assert.equal(changed.edge.db, -30);
});

test('setAgentResult stores the latest answer on the agent card and others read it like text', () => {
  const graph = createInitialGraph();
  const updated = setAgentResult(graph, {
    agentId: 'agent-seed',
    text: 'agent 的结论：结果占据 agent 卡本身',
  });
  assert.equal(updated.node.type, 'agent');
  assert.equal(updated.node.result, 'agent 的结论：结果占据 agent 卡本身');
  assert.equal(updated.graph.nodes.length, graph.nodes.length);
  assert.equal(updated.graph.edges.length, graph.edges.length);

  const reader: FieldNode = {
    id: 'agent-reader',
    type: 'agent',
    x: 520,
    y: 520,
    model: 'pi-runner/local',
    prompt: '读取结果',
    createdAt: 3,
  };
  updated.graph.nodes.push(reader);
  const recalled = recallFacts(updated.graph, {
    agentId: 'agent-reader',
    db: 0,
    query: '结论 结果占据 agent 卡本身',
  });
  assert.equal(recalled.facts[0].id, 'agent-seed');
  assert.equal(recalled.facts[0].text, 'agent 的结论：结果占据 agent 卡本身');
});

test('root agent: explicit id root first, otherwise topmost rootless agent', () => {
  const graph = createInitialGraph();
  assert.equal(resolveRootAgent(graph)?.id, 'agent-seed');

  graph.nodes.push(
    {
      id: 'agent-child',
      type: 'agent',
      x: 0,
      y: 0,
      model: 'pi-runner/local',
      prompt: 'child',
      createdAt: 3,
    },
    {
      id: 'agent-lower',
      type: 'agent',
      x: 0,
      y: 200,
      model: 'pi-runner/local',
      prompt: 'lower',
      createdAt: 4,
    }
  );
  // Edge direction is [recalled source, caller agent]: agent-seed recalls
  // agent-child, so agent-child is the recalled child and agent-seed remains root.
  graph.edges.push({ key: ['agent-child', 'agent-seed'], db: -10 });
  assert.equal(resolveRootAgent(graph)?.id, 'agent-seed');

  graph.nodes.push({
    id: 'root',
    type: 'agent',
    x: 999,
    y: 999,
    model: 'pi-runner/local',
    prompt: 'root prompt',
    createdAt: 5,
  });
  assert.equal(resolveRootAgent(graph)?.id, 'root');

  graph.nodes = graph.nodes.filter((node) => node.type !== 'agent');
  assert.equal(resolveRootAgent(graph), null);
});