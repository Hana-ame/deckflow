import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import type { Server } from 'node:http';
import { createSourceFieldApp } from '../server/sourceFieldServer.ts';

let server: Server;
let baseUrl = '';

before(async () => {
  const app = createSourceFieldApp();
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
    ['recall_facts', 'upsert_fact', 'list_connections', 'get_graph']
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
        dbm: -10,
      },
    }),
  });
  const data = (await response.json()) as any;
  assert.equal(response.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.result.singleRound, true);
  assert.equal(data.result.toolCalls.length, 1);
  assert.equal(data.result.toolCalls[0].tool, 'recall_facts');
  assert.ok(data.result.facts.length <= data.result.recallLimit);

  const testResponse = await fetch(`${baseUrl}/fn/sourcefield/agent/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const testData = (await testResponse.json()) as any;
  assert.equal(testData.ok, true);
  assert.equal(testData.results.length, 2);
  assert.ok(testData.results.every((item: any) => item.ok));
});