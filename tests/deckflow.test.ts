import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendAgentResultFact,
  cloneGraph,
  createInitialGraph,
  dbmInfo,
  edgeKey,
  enforceDegrees,
  normalizeDbm,
  recallFacts,
  setEdgeDbm,
  upsertFact,
} from '../src/engine/deckflow.ts';
import type { FieldGraph, FieldNode } from '../src/engine/deckflow.ts';
import { runAgentLocally } from '../src/engine/localRunner.ts';

test('initial graph: one text, one agent, latent edge hidden by default in UI', () => {
  const graph = createInitialGraph();
  assert.equal(graph.nodes.length, 2);
  assert.equal(graph.nodes.filter((node) => node.type === 'text').length, 1);
  assert.equal(graph.nodes.filter((node) => node.type === 'agent').length, 1);
  assert.equal(graph.edges.length, 1);
  const edge = graph.edges[0];
  assert.deepEqual(edge.key, edgeKey('text-seed', 'agent-seed'));
  assert.deepEqual(edge.key, ['text-seed', 'agent-seed']);
  const from = graph.nodes.find((node) => node.id === edge.key[0]);
  const to = graph.nodes.find((node) => node.id === edge.key[1]);
  assert.equal(from?.type, 'text');
  assert.equal(to?.type, 'agent');
});

test('cloneGraph normalizes old id/src-dst edges into [src, dst] keys', () => {
  const legacy = createInitialGraph() as unknown as {
    version: 1;
    nodes: FieldNode[];
    edges: Array<{ id: string; from: string; to: string; dbm: number }>;
  };
  legacy.edges = [
    {
      id: 'text-seed-agent-seed',
      from: 'text-seed',
      to: 'agent-seed',
      dbm: -10,
    },
  ];
  const migrated = cloneGraph(legacy as unknown as FieldGraph);
  assert.deepEqual(migrated.edges[0].key, ['text-seed', 'agent-seed']);
  assert.equal(migrated.edges[0].dbm, -10);
});

test('edge key is [src, dst] and dBm is mutable via setEdgeDbm', () => {
  const graph = createInitialGraph();
  const key = ['text-seed', 'agent-seed'];
  const first = setEdgeDbm(graph, { key, dbm: -20 });
  assert.deepEqual(first.key, key);
  assert.equal(first.previousDbm, -10);
  assert.equal(first.changed, true);
  assert.equal(first.graph.edges[0].dbm, -20);
  assert.deepEqual(first.graph.edges[0].key, key);

  const second = setEdgeDbm(first.graph, {
    src: 'text-seed',
    dst: 'agent-seed',
    dbm: 0,
  });
  assert.deepEqual(second.key, key);
  assert.equal(second.previousDbm, -20);
  assert.equal(second.graph.edges[0].dbm, 0);
  assert.throws(
    () => setEdgeDbm(second.graph, { key: ['no-such-edge', 'agent-seed'], dbm: -10 }),
    /Edge not found/
  );
});

test('dBm mapping: 0 strict, negative widens recall and degree limits', () => {
  assert.equal(normalizeDbm(5), 0);
  assert.equal(normalizeDbm(-5), -10);
  assert.equal(normalizeDbm(-29), -30);
  assert.deepEqual(
    [0, -10, -20, -30].map((value) => {
      const info = dbmInfo(value);
      return [info.recallLimit, info.hops, info.degreeLimit];
    }),
    [
      [1, 1, 2],
      [3, 1, 4],
      [5, 2, 6],
      [7, 2, 8],
    ]
  );
});

test('recall respects dBm limits and only emits text -> agent edges', () => {
  let graph = createInitialGraph();
  for (let index = 1; index <= 6; index += 1) {
    graph = upsertFact(graph, {
      text: `事实 ${index}：DeckFlow 的 dBm 强度规则与事实召回。`,
      dbm: -10,
    }).graph;
  }

  const atMinus10 = recallFacts(graph, {
    agentId: 'agent-seed',
    query: 'dBm 强度规则 事实',
    dbm: -10,
  });
  assert.equal(atMinus10.limit, 3);
  assert.equal(atMinus10.facts.length, 3);

  const atZero = recallFacts(graph, {
    agentId: 'agent-seed',
    query: 'dBm 强度规则 事实',
    dbm: 0,
  });
  assert.equal(atZero.limit, 1);
  assert.equal(atZero.facts.length, 1);

  for (const edge of atMinus10.graph.edges) {
    const from = atMinus10.graph.nodes.find((node) => node.id === edge.key[0]);
    const to = atMinus10.graph.nodes.find((node) => node.id === edge.key[1]);
    assert.equal(from?.type, 'text');
    assert.equal(to?.type, 'agent');
  }
});

test('agent in-degree overflow inserts an isolation relay agent + relay fact', () => {
  const graph = createInitialGraph();
  for (let index = 1; index <= 4; index += 1) {
    const node: FieldNode = {
      id: `text-fit-${index}`,
      type: 'text',
      x: 80 * index,
      y: 520,
      text: `待隔离事实 ${index}`,
      createdAt: index,
    };
    graph.nodes.push(node);
    graph.edges.push({
      key: [node.id, 'agent-seed'],
      dbm: 0,
    });
  }
  assert.equal(graph.edges.filter((edge) => edge.key[1] === 'agent-seed').length, 5);

  const enforced = enforceDegrees(graph, 0);
  const targetIncoming = enforced.graph.edges.filter(
    (edge) => edge.key[1] === 'agent-seed'
  );
  assert.ok(targetIncoming.length <= 2, `target degree ${targetIncoming.length}`);
  assert.ok(
    enforced.insertedNodeIds.some((id) => id.startsWith('agent-relay')),
    'expected relay agent'
  );
  assert.ok(
    enforced.insertedNodeIds.some((id) => id.startsWith('text-relay')),
    'expected relay fact'
  );
  for (const edge of enforced.graph.edges) {
    const from = enforced.graph.nodes.find((node) => node.id === edge.key[0]);
    const to = enforced.graph.nodes.find((node) => node.id === edge.key[1]);
    assert.equal(from?.type, 'text');
    assert.equal(to?.type, 'agent');
  }
});

test('text out-degree overflow clones a mirror fact source', () => {
  const graph: FieldGraph = createInitialGraph();
  for (let index = 1; index <= 3; index += 1) {
    const agentId = `agent-extra-${index}`;
    graph.nodes.push({
      id: agentId,
      type: 'agent',
      x: 610,
      y: 420 + index * 180,
      model: 'pi-runner/local',
      prompt: '测试',
      createdAt: index,
    });
    graph.edges.push({
      key: ['text-seed', agentId],
      dbm: 0,
    });
  }
  assert.equal(graph.edges.filter((edge) => edge.key[0] === 'text-seed').length, 4);

  const enforced = enforceDegrees(graph, 0);
  assert.ok(
    enforced.insertedNodeIds.some((id) => id.startsWith('text-mirror')),
    'expected mirror text fact source'
  );
  assert.ok(
    enforced.graph.edges.filter((edge) => edge.key[0] === 'text-seed').length <= 2
  );
  for (const edge of enforced.graph.edges) {
    const from = enforced.graph.nodes.find((node) => node.id === edge.key[0]);
    const to = enforced.graph.nodes.find((node) => node.id === edge.key[1]);
    assert.equal(from?.type, 'text');
    assert.equal(to?.type, 'agent');
  }
});

test('local static fallback mirrors pi-runner single-round semantics', () => {
  const { result, graph } = runAgentLocally(createInitialGraph(), {
    agentId: 'agent-seed',
    model: 'test/local',
    prompt: 'DeckFlow 的强度规则是什么？',
  });
  assert.equal(result.singleRound, true);
  assert.equal(result.dbm, -10);
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].tool, 'recall_facts');
  assert.equal(result.toolCalls[0].arguments.dbm, -10);
  assert.ok(result.facts.length <= result.recallLimit);
  assert.match(result.answer, /test\/local/);
  assert.equal(graph.version, 1);

  // Agent can choose and change tool dBm; the [src, dst] edge reflects the new value.
  const changed = runAgentLocally(createInitialGraph(), {
    agentId: 'agent-seed',
    model: 'test/local',
    prompt: '请用 -20 dBm 召回 DeckFlow 的强度规则。',
  });
  assert.equal(changed.result.dbm, -20);
  assert.equal(changed.result.toolCalls[0].arguments.dbm, -20);
  assert.equal(changed.graph.edges[0].dbm, -20);

  // Agent output is a separate fact box; later agents can recall it as text.
  assert.equal(graph.nodes.length, 3);
  const resultNode = graph.nodes.find((node) => node.id === result.resultFactId);
  assert.ok(resultNode);
  assert.equal(resultNode.type, 'text');
  assert.equal('origin' in resultNode, false);
  assert.equal('dbm' in resultNode, false);
  assert.equal(resultNode.text, result.answer);
  assert.equal(graph.edges.length, 1);
});

test('appendAgentResultFact adds a standalone text fact below the producing agent', () => {
  const graph = createInitialGraph();
  const appended = appendAgentResultFact(graph, {
    agentId: 'agent-seed',
    text: 'agent 的结论：事实结果也是一条事实框',
  });
  assert.equal(appended.node.type, 'text');
  assert.equal('origin' in appended.node, false);
  assert.equal('dbm' in appended.node, false);
  assert.ok(appended.node.y > appended.graph.nodes.find((node) => node.id === 'agent-seed')!.y + 180);
  assert.equal(appended.graph.nodes.length, 3);
  assert.equal(appended.graph.edges.length, 1);
});