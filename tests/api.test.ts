import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { Server } from 'node:http';
import { createSourceFieldApp } from '../server/sourceFieldServer.ts';

let app: ReturnType<typeof createSourceFieldApp>;
let server: Server;
let baseUrl = '';

before(async () => {
  app = createSourceFieldApp({ dbPath: ':memory:' });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  (app.locals.db as { close: () => void }).close();
});

async function rpc(method: string, params: Record<string, unknown>, id: number) {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  return (await response.json()) as {
    result?: {
      tools?: Array<{ name: string }>;
      serverInfo?: { name: string };
      structuredContent?: Record<string, any>;
      isError?: boolean;
    };
    error?: { message: string };
  };
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  id: number
): Promise<Record<string, any>> {
  const payload = await rpc('tools/call', { name, arguments: args }, id);
  assert.equal(payload.result?.isError, false, JSON.stringify(payload));
  return payload.result?.structuredContent ?? {};
}

test('health and initial state expose one text + one agent + one latent edge', async () => {
  const health = (await (await fetch(`${baseUrl}/health`)).json()) as any;
  assert.equal(health.ok, true);
  assert.deepEqual(health.stats, { texts: 1, agents: 1, edges: 1 });

  const state = (await (await fetch(`${baseUrl}/api/state`)).json()) as any;
  assert.equal(state.graph.nodes.length, 2);
  assert.equal(state.graph.edges.length, 1);
});

test('MCP initialize and tools/list', async () => {
  const init = await rpc(
    'initialize',
    { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test' } },
    1
  );
  assert.equal(init.result?.serverInfo?.name, 'sourcefield');

  const tools = await rpc('tools/list', {}, 2);
  assert.deepEqual(
    tools.result?.tools?.map((tool) => tool.name),
    ['recall_facts', 'set_dbm', 'upsert_fact', 'list_connections', 'get_graph']
  );
});

test('MCP recall_facts respects dBm limits and upsert adds facts', async () => {
  const texts = [
    '事实 A：0 dBm 最严，只召回 1 条。',
    '事实 B：-10 dBm 召回 3 条。',
    '事实 C：-20 dBm 召回 5 条。',
    '事实 D：hover 时才显示潜线。',
  ];
  for (let index = 0; index < texts.length; index += 1) {
    await callTool('upsert_fact', { text: texts[index] }, 10 + index);
  }

  const atMinus10 = await callTool(
    'recall_facts',
    { agentId: 'agent-seed', query: '事实 dBm 强度 潜线', dbm: -10 },
    20
  );
  assert.equal(atMinus10.facts.length, 3);
  assert.equal(atMinus10.limit, 3);
  assert.equal(atMinus10.degreeLimit, 4);

  const atZero = await callTool(
    'recall_facts',
    { agentId: 'agent-seed', query: '事实 dBm 强度 潜线', dbm: 0 },
    21
  );
  assert.equal(atZero.facts.length, 1);
  assert.equal(atZero.limit, 1);
  assert.equal(atZero.degreeLimit, 2);

  const activeEdges = await callTool('list_connections', { agentId: 'agent-seed' }, 22);
  assert.ok(Array.isArray(activeEdges.connections));
  assert.ok(activeEdges.connections.every((edge: any) => edge.dbm <= 0));
});

test('pi-runner compatible /fn endpoint runs one round and exposes testCases', async () => {
  const response = await fetch(`${baseUrl}/fn/sourcefield/agent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      input: {
        agentId: 'agent-seed',
        model: 'pi-runner/local',
        prompt: 'SourceField 的强度规则是什么？',
      },
    }),
  });
  const data = (await response.json()) as any;
  assert.equal(response.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.result.singleRound, true);
  assert.equal(data.result.dbm, -10);
  assert.equal(data.result.toolCalls.length, 1);
  assert.equal(data.result.toolCalls[0].tool, 'recall_facts');
  assert.equal(data.result.toolCalls[0].arguments.dbm, -10);
  assert.ok(data.result.facts.length <= data.result.recallLimit);

  const testResponse = await fetch(`${baseUrl}/fn/sourcefield/agent/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const testData = (await testResponse.json()) as any;
  assert.equal(testData.ok, true);
  assert.equal(testData.results.length, 3);
  assert.ok(testData.results.every((item: any) => item.ok));
  assert.equal(testData.results[2].result.dbm, -20);
});

test('canvas /api/sync and MCP tools share one SQLite DB and dBm comes from the tool call', async () => {
  const stateResponse = await fetch(`${baseUrl}/api/state`);
  const state = (await stateResponse.json()) as any;
  const graph = state.graph;
  graph.nodes.push({
    id: 'text-shared-db',
    type: 'text',
    x: 120,
    y: 420,
    text: '统一 DB 事实：SourceField 共享 SQLite，调阅强度由 tool 参数指定',
    createdAt: Date.now(),
  });
  const syncResponse = await fetch(`${baseUrl}/api/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ graph }),
  });
  assert.equal(syncResponse.status, 200);

  const mcpResponse = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'recall_facts',
        arguments: {
          agentId: 'agent-seed',
          query: '统一 DB 事实 SourceField 共享 SQLite 调阅强度 tool 参数',
          dbm: -10,
        },
      },
    }),
  });
  const mcpData = (await mcpResponse.json()) as any;
  const payload = JSON.parse(mcpData.result.content[0].text);
  assert.ok(
    payload.facts.some((fact: any) => fact.id === 'text-shared-db'),
    'MCP recall_facts must read the fact written by canvas /api/sync from the same DB'
  );
  assert.equal(payload.dbm, -10);

  const fnResponse = await fetch(`${baseUrl}/fn/sourcefield/agent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      input: {
        agentId: 'agent-seed',
        model: 'pi-runner/local',
        prompt: '统一 DB 事实：调阅强度由 tool 参数指定吗？',
      },
    }),
  });
  const fnData = (await fnResponse.json()) as any;
  assert.equal(fnData.ok, true);
  assert.equal(fnData.result.dbm, -10);
  assert.ok(fnData.result.facts.some((fact: any) => fact.id === 'text-shared-db'));
  assert.ok(fnData.graph.nodes.some((node: any) => node.id === 'text-shared-db'));
  assert.ok(fnData.result.resultFactId);
  const resultFact = fnData.graph.nodes.find(
    (node: any) => node.id === fnData.result.resultFactId
  );
  assert.equal(resultFact?.type, 'text');
  assert.equal('origin' in resultFact, false);
  assert.equal('dbm' in resultFact, false);
  assert.equal(resultFact?.text, fnData.result.answer);
});

test('set_dbm lets an agent change a src-dst edge dBm in the shared DB', async () => {
  const before = await callTool('list_connections', { agentId: 'agent-seed' }, 30);
  const target = before.connections.find((item: any) => item.to === 'agent-seed');
  assert.ok(target, 'expected an incoming edge for agent-seed');
  const key = `${target.from}-${target.to}`;
  assert.equal(target.key, key);
  assert.equal(target.id, key);

  const changed = await callTool('set_dbm', { key, dbm: -20 }, 31);
  assert.equal(changed.key, key);
  assert.equal(changed.src, target.from);
  assert.equal(changed.dst, target.to);
  assert.equal(changed.dbm, -20);
  assert.equal(changed.changed, true);
  const changedConnection = changed.connections.find((edge: any) => edge.key === key);
  assert.equal(changedConnection?.dbm, -20);
  assert.equal(changedConnection?.id, key);

  // dBm is mutable: the same src-dst key can be changed again via src + dst.
  const changedAgain = await callTool(
    'set_dbm',
    { src: target.from, dst: target.to, dbm: 0 },
    32
  );
  assert.equal(changedAgain.dbm, 0);
  assert.equal(changedAgain.previousDbm, -20);

  const state = (await (await fetch(`${baseUrl}/api/state`)).json()) as any;
  const edge = state.graph.edges.find((item: any) => item.id === key);
  assert.equal(edge?.dbm, 0);
});