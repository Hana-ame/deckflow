import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendAgentResultFact,
  createInitialGraph,
  dbmInfo,
  edgeKey,
  normalizeDbm,
  recallFacts,
  setEdgeDbm,
} from '../src/engine/deckflow.ts';
import type { FieldGraph, FieldNode } from '../src/engine/deckflow.ts';
import { runAgentLocally } from '../src/engine/localRunner.ts';

test('initial graph: one text, one agent, one latent edge', () => {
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

test('edge key is [src, dst] and dBm is mutable via setEdgeDbm', () => {
  const graph = createInitialGraph();
  const key = ['text-seed', 'agent-seed'];
  const first = setEdgeDbm(graph, { key, dbm: -20 });
  assert.deepEqual(first.key, key);
  assert.equal(first.previousDbm, -10);
  assert.equal(first.changed, true);
  assert.equal(first.graph.edges[0].dbm, -20);
  assert.deepEqual(first.graph.edges[0].key, key);

  const second = setEdgeDbm(first.graph, { key, dbm: 0 });
  assert.deepEqual(second.key, key);
  assert.equal(second.previousDbm, -20);
  assert.equal(second.graph.edges[0].dbm, 0);
  assert.throws(
    () => setEdgeDbm(second.graph, { key: ['no-such-edge', 'agent-seed'], dbm: -10 }),
    /Edge not found/
  );
  assert.throws(() => setEdgeDbm(second.graph, { key: 'bad', dbm: -10 }), /edge key/);
});

test('dBm mapping: 0 strict, negative widens recall limit', () => {
  assert.equal(normalizeDbm(5), 0);
  assert.equal(normalizeDbm(-5), -10);
  assert.equal(normalizeDbm(-29), -30);
  assert.deepEqual(
    [0, -10, -20, -30].map((value) => dbmInfo(value).limit),
    [1, 3, 5, 7]
  );
});

test('recall_facts picks other text/agent cards and writes their edge dBm', () => {
  const graph = createInitialGraph();
  graph.nodes[1].prompt = '强度规则 另一个agent';
  const otherAgent: FieldNode = {
    id: 'agent-other',
    type: 'agent',
    x: 520,
    y: 520,
    model: 'pi-runner/local',
    prompt: '强度规则 另一个agent 事实召回',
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

  const atMinus10 = recallFacts(graph, { agentId: 'agent-seed', dbm: -10 });
  assert.equal(atMinus10.limit, 3);
  assert.equal(atMinus10.facts.length, 3);
  assert.ok(atMinus10.facts.some((fact) => fact.type === 'text'));
  assert.ok(atMinus10.facts.some((fact) => fact.type === 'agent' && fact.id === 'agent-other'));
  assert.ok(atMinus10.facts.every((fact) => fact.id !== 'agent-seed'));
  const agentEdge = atMinus10.graph.edges.find(
    (edge) => edge.key[0] === 'agent-other' && edge.key[1] === 'agent-seed'
  );
  assert.ok(agentEdge);
  assert.equal(agentEdge.dbm, -10);

  const atZero = recallFacts(graph, { agentId: 'agent-seed', dbm: 0 });
  assert.equal(atZero.limit, 1);
  assert.equal(atZero.facts.length, 1);
  assert.ok(atZero.graph.edges.every((edge) => edge.key[1] === 'agent-seed'));
});

test('agent-to-agent edges can have their dBm changed later', () => {
  const graph = createInitialGraph();
  graph.nodes.push({
    id: 'agent-other',
    type: 'agent',
    x: 520,
    y: 520,
    model: 'pi-runner/local',
    prompt: '测试中继 agent 卡片',
    createdAt: 2,
  });
  const recalled = recallFacts(graph, { agentId: 'agent-seed', dbm: -10 });
  const key = ['agent-other', 'agent-seed'];
  const changed = setEdgeDbm(recalled.graph, { key, dbm: -30 });
  assert.deepEqual(changed.key, key);
  assert.equal(changed.edge.dbm, -30);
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
  assert.deepEqual(result.toolCalls[0].arguments, {
    agentId: 'agent-seed',
    dbm: -10,
  });
  assert.ok(result.facts.length <= result.recallLimit);
  assert.match(result.answer, /test\/local/);
  assert.equal(graph.version, 1);

  const changed = runAgentLocally(createInitialGraph(), {
    agentId: 'agent-seed',
    model: 'test/local',
    prompt: '请用 -20 dBm 召回 DeckFlow 的强度规则。',
  });
  assert.equal(changed.result.dbm, -20);
  assert.equal(changed.graph.edges[0].dbm, -20);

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