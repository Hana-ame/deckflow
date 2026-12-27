import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import type { Server } from 'node:http';
import { createDeckFlowApp } from '../server/deckflowServer.ts';

let app: ReturnType<typeof createDeckFlowApp>;
let server: Server;
let mockPiRunner: Server;
let baseUrl = '';
let previousPiRunnerUrl: string | undefined;
let testLogDir = '';
let queryLogPath = '';
let lastPromptBody: Record<string, any> = {};
let lastWorkspaceSnapshot: Record<string, any> = {};
let nextToolDbs = [-20];
const pollCounts = new Map<string, number>();
const resetSessions: string[] = [];

before(async () => {
  mockPiRunner = http.createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const match = url.pathname.match(
      /^\/pi\/admin\/sessions\/([^/]+)\/([^/]+)\/(prompt|state|reset)$/
    );
    if (!match) {
      send(404, { ok: false, error: 'Not found' });
      return;
    }
    const [, room, nodeId, action] = match;
    const key = `${room}/${nodeId}`;
    if (action === 'prompt' && req.method === 'POST') {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', async () => {
        lastPromptBody = JSON.parse(raw || '{}');
        const workdir = String(lastPromptBody.workdir || '');
        const readOptional = (filePath: string) =>
          fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
        const mcpRaw = readOptional(path.join(workdir, '.pi', 'mcp.json'));
        lastWorkspaceSnapshot = {
          mcp: mcpRaw ? JSON.parse(mcpRaw) : null,
          skill: readOptional(
            path.join(workdir, '.pi', 'skills', 'canvas', 'SKILL.md')
          ),
          skillTemplateCopied: fs.existsSync(
            path.join(workdir, '.pi', 'skills', 'canvas', 'mcp.json')
          ),
          settings: readOptional(path.join(workdir, '.pi', 'settings.json')),
        };
        pollCounts.set(key, 0);
        const agentMatch = /agentId=([A-Za-z0-9_-]+)/.exec(
          String(lastPromptBody.message || '')
        );
        if (
          agentMatch &&
          !String(lastPromptBody.workdir || '').includes('deckflow-agent-test')
        ) {
          for (const db of nextToolDbs) {
            await fetch(`${baseUrl}/mcp`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: Date.now(),
                method: 'tools/call',
                params: {
                  name: 'recall_facts',
                  arguments: { agentId: agentMatch[1], db },
                },
              }),
            });
          }
        }
        send(200, {
          ok: true,
          status: 'running',
          response: { success: true, data: { disposition: 'started' } },
        });
      });
      return;
    }
    if (action === 'state' && req.method === 'GET') {
      const count = (pollCounts.get(key) || 0) + 1;
      pollCounts.set(key, count);
      const done = count >= 2;
      send(200, {
        ok: true,
        status: done ? 'idle' : 'running',
        turnCount: done ? 1 : 0,
        outputText: done
          ? String(lastPromptBody.message || '').includes('引用日志')
            ? '答案参考 notes/text-ref.md 与 notes/text-ref2.md。'
            : String(lastPromptBody.message || '').includes('品牌清理测试')
              ? 'DeckFlow 的规则已在本画布中说明。'
              : `fake pi-runner answer model=${lastPromptBody.provider}/${lastPromptBody.model}`
          : '',
        lastStopReason: '',
        state: { isStreaming: !done },
      });
      return;
    }
    if (action === 'reset' && req.method === 'POST') {
      resetSessions.push(key);
      send(200, { ok: true });
      return;
    }
    send(405, { ok: false, error: 'Method not allowed' });
  });
  await new Promise<void>((resolve) => {
    mockPiRunner.listen(0, '127.0.0.1', () => resolve());
  });
  const mockAddress = mockPiRunner.address();
  assert.ok(mockAddress && typeof mockAddress === 'object');
  previousPiRunnerUrl = process.env.DECKFLOW_PI_RUNNER_URL;
  process.env.DECKFLOW_PI_RUNNER_URL = `http://127.0.0.1:${mockAddress.port}`;
  process.env.DECKFLOW_PI_TIMEOUT_MS = '5000';

  testLogDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deckflow-query-log-'));
  queryLogPath = path.join(testLogDir, 'query-log.jsonl');
  app = createDeckFlowApp({ dbPath: ':memory:', queryLogPath });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  if (previousPiRunnerUrl === undefined) delete process.env.DECKFLOW_PI_RUNNER_URL;
  else process.env.DECKFLOW_PI_RUNNER_URL = previousPiRunnerUrl;
  delete process.env.DECKFLOW_PI_TIMEOUT_MS;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  await new Promise<void>((resolve, reject) => {
    mockPiRunner.close((error) => (error ? reject(error) : resolve()));
  });
  (app.locals.db as { close: () => void }).close();
  fs.rmSync(testLogDir, { recursive: true, force: true });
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

async function getGraph() {
  const state = (await (await fetch(`${baseUrl}/api/state`)).json()) as any;
  return state.graph;
}

async function syncGraph(graph: any) {
  const response = await fetch(`${baseUrl}/api/sync`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ graph }),
  });
  assert.equal(response.status, 200);
}

test('health and initial state expose self-knowledge texts + one agent + one latent edge', async () => {
  const html = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
  assert.doesNotMatch(html, /deckflow/i);

  const health = (await (await fetch(`${baseUrl}/health`)).json()) as any;
  assert.equal(health.ok, true);
  assert.deepEqual(health.stats, { texts: 7, agents: 1, edges: 1 });

  const state = (await (await fetch(`${baseUrl}/api/state`)).json()) as any;
  assert.equal(state.graph.nodes.length, 8);
  assert.equal(state.graph.edges.length, 1);
  assert.doesNotMatch(JSON.stringify(state.graph), /deckflow/i);
});

test('MCP exposes recall_facts, set_db, set_position and ask_root_agent', async () => {
  const init = await rpc(
    'initialize',
    { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test' } },
    1
  );
  assert.equal(init.result?.serverInfo?.name, 'canvas');

  const tools = await rpc('tools/list', {}, 2);
  assert.deepEqual(
    tools.result?.tools?.map((tool) => tool.name),
    ['recall_facts', 'set_db', 'set_position', 'ask_root_agent']
  );
});

test('MCP recall_facts uses agent + dB to recall other text/agent cards', async () => {
  const graph = await getGraph();
  graph.nodes.push(
    {
      id: 'agent-other',
      type: 'agent',
      x: 520,
      y: 520,
      model: 'sensenova/sensenova-6.8-flash-lite',
      prompt: '测试召回 agent 卡片 强度规则',
      result:
        '先用 recall_facts 召回画布上的说明卡片，再简要介绍这个画布的规则和用法。测试召回 agent 卡片',
      createdAt: 10,
    },
    {
      id: 'text-a',
      type: 'text',
      x: 50,
      y: 420,
      text: '测试召回 text 卡片 强度规则',
      createdAt: 11,
    },
    {
      id: 'text-b',
      type: 'text',
      x: 50,
      y: 620,
      text: '另一条事实 强度规则',
      createdAt: 12,
    }
  );
  await syncGraph(graph);

  const atMinus10 = await callTool(
    'recall_facts',
    { agentId: 'agent-seed', db: -10 },
    20
  );
  assert.equal(atMinus10.limit, 3);
  assert.equal(atMinus10.facts.length, 3);
  assert.ok(atMinus10.facts.some((fact: any) => fact.id === 'agent-other' && fact.type === 'agent'));
  assert.ok(atMinus10.facts.some((fact: any) => fact.type === 'text'));
  assert.equal('degreeLimit' in atMinus10, false);

  const atZero = await callTool('recall_facts', { agentId: 'agent-seed', db: 0 }, 21);
  assert.equal(atZero.limit, 1);
  assert.equal(atZero.facts.length, 1);

  const edges = (await getGraph()).edges;
  const recalledAgentEdge = edges.find(
    (edge: any) => edge.key[0] === 'agent-other' && edge.key[1] === 'agent-seed'
  );
  assert.ok(recalledAgentEdge);
  // The 0 dB call may recall the same agent again and becomes the final dB.
  assert.equal(recalledAgentEdge.db, atZero.db);
});

test('MCP recall_facts prior weight contributes baseline so established neighbors beat a weak text hit', async () => {
  const original = await getGraph();
  const nodes: any[] = [
    {
      id: 'agent-prior-root',
      type: 'agent',
      x: 0,
      y: 0,
      model: 'sensenova/sensenova-6.8-flash-lite',
      prompt: '规则',
      result: '根结果',
      createdAt: 1,
    },
  ];
  const edges: any[] = [];
  for (let index = 0; index < 9; index += 1) {
    const id = `agent-prior-child-${index}`;
    nodes.push({
      id,
      type: 'agent',
      x: 0,
      y: 120 + index * 40,
      model: 'sensenova/sensenova-6.8-flash-lite',
      prompt: '无关配置',
      result: index === 0 ? '杂项入口' : `无关内容 ${index}`,
      createdAt: 2 + index,
    });
    edges.push({ key: [id, 'agent-prior-root'], db: -9.542425 });
  }
  nodes.push({
    id: 'text-weak-hit',
    type: 'text',
    x: 300,
    y: 0,
    text: 'alpha beta gamma delta',
    createdAt: 99,
  });
  try {
    await syncGraph({ version: 1, nodes, edges });
    const recalled = await callTool(
      'recall_facts',
      { agentId: 'agent-prior-root', db: -40, query: 'alpha beta gamma delta epsilon 杂项' },
      22
    );
    assert.equal(recalled.limit, 9);
    assert.equal(recalled.facts.length, 9);
    assert.ok(recalled.facts.every((fact: any) => fact.type === 'agent'));
    assert.equal(recalled.facts.some((fact: any) => fact.id === 'text-weak-hit'), false);
    assert.ok(
      recalled.facts.every((fact: any) => String(fact.id).startsWith('agent-prior-child-'))
    );
    const state = await getGraph();
    const rootEdges = state.edges.filter((edge: any) => edge.key[1] === 'agent-prior-root');
    assert.equal(rootEdges.length, 9);
    assert.ok(rootEdges.every((edge: any) => edge.db === -40));
  } finally {
    await syncGraph(original);
  }
});

test('MCP set_db modifies an existing [src, dst] edge and persists it', async () => {
  const graph = await getGraph();
  const target = graph.edges[0];
  assert.ok(target);
  const key = [...target.key];

  const changed = await callTool('set_db', { key, db: -20 }, 30);
  assert.deepEqual(changed.key, key);
  assert.equal(changed.db, -20);
  assert.equal(changed.changed, true);

  const state = await getGraph();
  const edge = state.edges.find(
    (item: any) => item.key[0] === key[0] && item.key[1] === key[1]
  );
  assert.equal(edge?.db, -20);

  const bad = await rpc('tools/call', { name: 'set_db', arguments: { key: 'bad', db: 0 } }, 31);
  assert.equal(bad.result?.isError, true);
});

test('MCP set_position updates node coordinates in DB and drag sync persists', async () => {
  const moved = await callTool(
    'set_position',
    { nodeId: 'text-seed', x: 321, y: 654 },
    32
  );
  assert.equal(moved.nodeId, 'text-seed');
  assert.equal(moved.x, 321);
  assert.equal(moved.y, 654);
  assert.equal(moved.previous.x, 50);
  assert.equal(moved.previous.y, 40);
  assert.equal(moved.changed, true);

  const afterMcp = await getGraph();
  const textNode = afterMcp.nodes.find((node: any) => node.id === 'text-seed');
  assert.equal(textNode.x, 321);
  assert.equal(textNode.y, 654);

  const bad = await rpc(
    'tools/call',
    { name: 'set_position', arguments: { nodeId: 'no-such-node', x: 1, y: 2 } },
    33
  );
  assert.equal(bad.result?.isError, true);

  // Dragging on canvas posts the whole graph to /api/sync; coordinates persist in the same DB.
  const dragged = await getGraph();
  const dragTarget = dragged.nodes.find((node: any) => node.id === 'text-seed');
  dragTarget.x = 111;
  dragTarget.y = 222;
  await syncGraph(dragged);
  const afterDrag = await getGraph();
  const movedAgain = afterDrag.nodes.find((node: any) => node.id === 'text-seed');
  assert.equal(movedAgain.x, 111);
  assert.equal(movedAgain.y, 222);
});

test('pi-runner compatible /fn endpoint runs one round and exposes testCases', async () => {
  nextToolDbs = [-10, -20];
  const response = await fetch(`${baseUrl}/fn/deckflow/agent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      input: {
        agentId: 'agent-seed',
        model: 'sensenova/sensenova-6.8-flash-lite',
        prompt: '这个画布的规则和用法是什么？',
      },
    }),
  });
  const data = (await response.json()) as any;
  assert.equal(response.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.result.singleRound, true);
  assert.equal(data.result.model, 'sensenova/sensenova-6.8-flash-lite');
  assert.equal(data.result.runner, 'pi-runner');
  assert.match(
    data.result.answer,
    /^fake pi-runner answer model=sensenova\/sensenova-6\.8-flash-lite$/
  );
  assert.equal(lastPromptBody.backend, 'pi');
  assert.equal(lastPromptBody.provider, 'sensenova');
  assert.equal(lastPromptBody.model, 'sensenova-6.8-flash-lite');
  assert.equal(lastPromptBody.toolProfile, 'full');
  assert.match(String(lastPromptBody.workdir), /agent-workspaces/);
  assert.match(lastPromptBody.message, /agentId=agent-seed/);
  assert.doesNotMatch(lastPromptBody.message, /mcp__/);
  assert.doesNotMatch(lastPromptBody.message, /deckflow/i);
  assert.match(lastPromptBody.message, /这个画布的规则和用法是什么？/);
  assert.equal(
    lastWorkspaceSnapshot.mcp?.mcpServers?.canvas?.url,
    `${baseUrl}/mcp?agentId=agent-seed`
  );
  assert.equal(
    lastWorkspaceSnapshot.mcp?.mcpServers?.canvas?.exposure,
    'deferred'
  );
  assert.doesNotMatch(JSON.stringify(lastWorkspaceSnapshot.mcp), /deckflow/i);
  assert.match(String(lastWorkspaceSnapshot.skill), /^---\nname: canvas\n/);
  assert.doesNotMatch(String(lastWorkspaceSnapshot.skill), /deckflow/i);
  assert.match(String(lastWorkspaceSnapshot.skill), /tool_search/);
  assert.match(String(lastWorkspaceSnapshot.skill), /recall_facts/);
  assert.match(String(lastWorkspaceSnapshot.skill), /set_db/);
  assert.match(String(lastWorkspaceSnapshot.skill), /set_position/);
  assert.equal(lastWorkspaceSnapshot.skillTemplateCopied, false);
  assert.equal(lastWorkspaceSnapshot.settings, null);
  assert.ok(resetSessions.length >= 1);
  assert.equal(data.result.db, -20);
  assert.equal(data.result.toolCalls.length, 2);
  assert.equal(data.result.toolCalls[0].tool, 'recall_facts');
  assert.deepEqual(data.result.toolCalls[0].arguments, {
    agentId: 'agent-seed',
    db: -10,
  });
  assert.deepEqual(data.result.toolCalls[1].arguments, {
    agentId: 'agent-seed',
    db: -20,
  });
  assert.equal('resultFactId' in data.result, false);
  assert.equal(
    data.graph.nodes.find((node: any) => node.id === 'agent-seed')?.result,
    data.result.answer
  );
  assert.equal(
    data.graph.nodes.some((node: any) => node.id.startsWith('text-result-')),
    false
  );
  assert.ok(data.result.facts.length <= data.result.recallLimit);
  const afterRunGraph = await getGraph();
  const recalledEdges = afterRunGraph.edges.filter(
    (edge: any) => edge.key[1] === 'agent-seed' && data.result.facts.includes(edge.key[0])
  );
  assert.ok(recalledEdges.length > 0);
  assert.ok(recalledEdges.every((edge: any) => edge.db === -20));

  const logsResponse = await fetch(
    `${baseUrl}/api/query-logs?agentId=agent-seed&limit=10`
  );
  const logData = (await logsResponse.json()) as any;
  assert.equal(logsResponse.status, 200);
  assert.equal(logData.ok, true);
  assert.equal(logData.logPath, queryLogPath);
  assert.ok(logData.logs.length >= 1);
  const queryLog = logData.logs.at(-1);
  assert.equal(queryLog.id, data.result.queryId);
  assert.equal(queryLog.status, 'ok');
  assert.equal(queryLog.agentId, 'agent-seed');
  assert.equal(queryLog.model, 'sensenova/sensenova-6.8-flash-lite');
  assert.equal(queryLog.prompt, '这个画布的规则和用法是什么？');
  assert.equal(queryLog.answer, data.result.answer);
  assert.equal(queryLog.db, -20);
  assert.deepEqual(queryLog.calls.map((call: any) => call.db), [-10, -20]);
  assert.ok(queryLog.calls[1].factIds.length > 0);
  assert.equal(queryLog.trajectory.length, 2);
  assert.ok(
    queryLog.trajectory.every(
      (event: any) =>
        event.tool === 'recall_facts' && event.arguments.agentId === 'agent-seed'
    )
  );
  assert.equal('resultFactId' in queryLog, false);
  assert.ok(queryLog.edges.length > 0);
  const lastRecallFactIds = new Set(data.result.facts);
  const recalledInLog = queryLog.edges.filter((edge: any) =>
    lastRecallFactIds.has(edge.key[0])
  );
  assert.ok(recalledInLog.length > 0);
  assert.ok(recalledInLog.every((edge: any) => edge.db === -20));
  const textIdsAfterRun = new Set(
    afterRunGraph.nodes
      .filter((node: any) => node.type === 'text')
      .map((node: any) => node.id)
  );
  const incomingTextEdges = queryLog.edges.filter((edge: any) =>
    textIdsAfterRun.has(edge.key[0])
  );
  const expectedWeightSum = incomingTextEdges.reduce(
    (sum: number, edge: any) => sum + 10 ** (edge.db / 10),
    0
  );
  assert.ok(Math.abs(queryLog.textWeightSum - expectedWeightSum) < 1e-9);
  assert.ok(
    Math.abs(queryLog.textTotalDb - 10 * Math.log10(expectedWeightSum)) < 1e-9
  );
  assert.equal(queryLog.textEdgeCount, incomingTextEdges.length);
  assert.equal(
    queryLog.textWeightWithinTarget,
    Math.abs(queryLog.textWeightSum - 1) <= 1e-6
  );

  const testResponse = await fetch(`${baseUrl}/fn/deckflow/agent/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const testData = (await testResponse.json()) as any;
  assert.equal(testData.ok, true);
  assert.equal(testData.results.length, 3);
  assert.ok(testData.results.every((item: any) => item.ok));
  assert.equal(testData.results[2].result.db, null);
  nextToolDbs = [-20];
});

test('agent result card strips hidden product names before display', async () => {
  nextToolDbs = [];
  const response = await fetch(`${baseUrl}/fn/deckflow/agent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      input: {
        agentId: 'agent-seed',
        model: 'sensenova/sensenova-6.8-flash-lite',
        prompt: '品牌清理测试',
      },
    }),
  });
  const data = (await response.json()) as any;
  assert.equal(response.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.result.answer, '本画布的规则已在本画布中说明。');
  const resultAgent = data.graph.nodes.find((node: any) => node.id === 'agent-seed');
  assert.equal(resultAgent?.result, '本画布的规则已在本画布中说明。');
  assert.equal('resultFactId' in data.result, false);
  assert.doesNotMatch(JSON.stringify(data.graph), /deckflow|flowdeck|sourcefield/i);
  nextToolDbs = [-20];
});

test('query log apply-db normalizes referenced text weights to linear sum 1', async () => {
  const graph = await getGraph();
  graph.nodes.push(
    {
      id: 'text-ref',
      type: 'text',
      x: 100,
      y: 1000,
      text: 'notes/text-ref.md\n参考文章标题',
      createdAt: 30,
    },
    {
      id: 'text-ref2',
      type: 'text',
      x: 100,
      y: 1150,
      text: 'notes/text-ref2.md\n参考第二篇',
      createdAt: 31,
    }
  );
  graph.nodes.find((node: any) => node.id === 'agent-seed').prompt =
    'notes/text-ref.md notes/text-ref2.md 参考文章标题 参考第二篇';
  await syncGraph(graph);
  nextToolDbs = [-30];
  const response = await fetch(`${baseUrl}/fn/deckflow/agent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      input: {
        agentId: 'agent-seed',
        model: 'sensenova/sensenova-6.8-flash-lite',
        prompt: '引用日志：回答必须参考 notes/text-ref.md 和 notes/text-ref2.md',
      },
    }),
  });
  const data = (await response.json()) as any;
  assert.equal(data.ok, true);
  const applyResponse = await fetch(
    `${baseUrl}/api/query-logs/${data.result.queryId}/apply-db`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }
  );
  const applied = (await applyResponse.json()) as any;
  assert.equal(applyResponse.status, 200);
  assert.equal(applied.ok, true);
  assert.deepEqual(applied.references.sort(), ['text-ref', 'text-ref2']);
  assert.equal(applied.textWeightTarget, 1);
  assert.ok(Math.abs(applied.textWeightSum - 1) <= 1e-6);
  assert.ok(Math.abs(applied.textTotalDb) <= 1e-6);
  assert.equal(applied.textWeightWithinTarget, true);
  assert.ok(
    applied.updates.some(
      (update: any) => update.key[0] === 'text-ref' && update.reference === true
    )
  );
  assert.ok(applied.updates.every((update: any) => typeof update.db === 'number'));
  const after = await getGraph();
  const textIds = new Set(
    after.nodes.filter((node: any) => node.type === 'text').map((node: any) => node.id)
  );
  const incomingTextEdges = after.edges.filter(
    (edge: any) => edge.key[1] === 'agent-seed' && textIds.has(edge.key[0])
  );
  const weightSum = incomingTextEdges.reduce(
    (sum: number, edge: any) => sum + 10 ** (edge.db / 10),
    0
  );
  assert.ok(Math.abs(weightSum - 1) <= 1e-5);
  const refDb = incomingTextEdges
    .filter((edge: any) => ['text-ref', 'text-ref2'].includes(edge.key[0]))
    .map((edge: any) => edge.db);
  const otherDb = incomingTextEdges
    .filter((edge: any) => !['text-ref', 'text-ref2'].includes(edge.key[0]))
    .map((edge: any) => edge.db);
  assert.ok(refDb.length === 2);
  assert.ok(refDb.every((db: number) => otherDb.every((other: number) => db > other)));
  const logLines = fs
    .readFileSync(queryLogPath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const audit = logLines.at(-1);
  assert.equal(audit.kind, 'apply_db');
  assert.equal(audit.targetQueryId, data.result.queryId);
  assert.equal(audit.textWeightWithinTarget, true);
  nextToolDbs = [-20];
});

test('query log apply-db recycles referenced agent cards and normalizes agent incoming edges', async () => {
  const graph = await getGraph();
  graph.nodes.push(
    {
      id: 'agent-helper',
      type: 'agent',
      x: 600,
      y: 1000,
      model: 'sensenova/sensenova-6.8-flash-lite',
      prompt: '辅助 Agent',
      result: '辅助域摘要：参考入口',
      createdAt: 32,
    },
    {
      id: 'agent-helper2',
      type: 'agent',
      x: 600,
      y: 1200,
      model: 'sensenova/sensenova-6.8-flash-lite',
      prompt: '另一个辅助 Agent',
      result: '另一辅助域摘要',
      createdAt: 33,
    }
  );
  const nodeTypeById = new Map(graph.nodes.map((node: any) => [node.id, node.type]));
  const agentIds = new Set(['agent-helper', 'agent-helper2']);
  graph.edges = graph.edges.filter(
    (edge: any) =>
      !(edge.key[1] === 'agent-seed' && nodeTypeById.get(edge.key[0]) === 'agent')
  );
  graph.edges.push({ key: ['agent-helper2', 'agent-seed'], db: -20 });
  await syncGraph(graph);

  const logId = 'log-agent-ref-test';
  fs.appendFileSync(
    queryLogPath,
    `${JSON.stringify({
      id: logId,
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 1,
      status: 'ok',
      agentId: 'agent-seed',
      model: 'sensenova/sensenova-6.8-flash-lite',
      prompt: '日志回收测试',
      answer: '结论参考 agent-helper 的辅助域摘要',
      db: -10,
      calls: [],
      trajectory: [
        {
          at: new Date().toISOString(),
          tool: 'recall_facts',
          arguments: { agentId: 'agent-seed', db: -10 },
          returned: 1,
          factIds: ['agent-helper'],
          facts: [{ id: 'agent-helper', type: 'agent', text: '辅助域摘要：参考入口' }],
        },
      ],
      edges: [],
      textEdgeCount: 0,
      textWeightSum: 0,
      textTotalDb: null,
      textWeightWithinTarget: false,
      error: null,
    })}\n`
  );

  const response = await fetch(`${baseUrl}/api/query-logs/${logId}/apply-db`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const applied = (await response.json()) as any;
  assert.equal(response.status, 200);
  assert.equal(applied.ok, true);
  assert.deepEqual(applied.references, ['agent-helper']);
  assert.equal(applied.weightWithinTarget, true);
  assert.ok(Math.abs(applied.weightGroups.agent.weightSum - 1) <= 1e-6);
  assert.ok(
    applied.updates.some(
      (update: any) =>
        update.key[0] === 'agent-helper' &&
        update.sourceType === 'agent' &&
        update.reference === true
    )
  );
  const after = await getGraph();
  const incomingAgentEdges = after.edges.filter((edge: any) =>
    edge.key[1] === 'agent-seed' && agentIds.has(edge.key[0])
  );
  const weightSum = incomingAgentEdges.reduce(
    (sum: number, edge: any) => sum + 10 ** (edge.db / 10),
    0
  );
  assert.ok(Math.abs(weightSum - 1) <= 1e-5);
  const logsAfter = (await (
    await fetch(`${baseUrl}/api/query-logs?agentId=agent-seed&limit=100`)
  ).json()) as any;
  const recycledLog = logsAfter.logs.find((item: any) => item.id === logId);
  assert.equal(recycledLog?.recycled, true);
  assert.ok(recycledLog?.recycledAt);
});

test('canvas /api/sync and MCP recall share one SQLite DB', async () => {
  const graph = await getGraph();
  graph.nodes.push(
    {
      id: 'agent-shared',
      type: 'agent',
      x: 520,
      y: 780,
      model: 'sensenova/sensenova-6.8-flash-lite',
      prompt: '唯一暗号 alpha-9271',
      createdAt: 20,
    },
    {
      id: 'text-shared-db',
      type: 'text',
      x: 120,
      y: 420,
      text: '唯一暗号 alpha-9271 共享 SQLite',
      createdAt: 21,
    }
  );
  await syncGraph(graph);

  const payload = await callTool(
    'recall_facts',
    { agentId: 'agent-shared', db: -10 },
    40
  );
  assert.ok(payload.facts.some((fact: any) => fact.id === 'text-shared-db'));
  assert.equal(payload.db, -10);
});

test('HTTP /api/ask and MCP ask_root_agent run the root agent with system prompt first', async () => {
  const graph = await getGraph();
  graph.nodes.push({
    id: 'root',
    type: 'agent',
    x: 0,
    y: 0,
    model: 'sensenova/sensenova-6.8-flash-lite',
    prompt: '系统提示：按画布规则回答',
    createdAt: 90,
  });
  await syncGraph(graph);

  nextToolDbs = [];
  const missing = await fetch(`${baseUrl}/api/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question: '   ' }),
  });
  assert.equal(missing.status, 400);
  assert.equal(((await missing.json()) as any).ok, false);

  const question = '用户问题：这个画布是什么？';
  const response = await fetch(`${baseUrl}/api/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question }),
  });
  const data = (await response.json()) as any;
  assert.equal(response.status, 200);
  assert.equal(data.ok, true);
  assert.equal(data.rootAgentId, 'root');
  assert.equal(data.question, question);
  assert.equal(data.result.agentId, 'root');
  assert.equal(data.result.prompt, `系统提示：按画布规则回答\n\n${question}`);
  assert.match(data.result.answer, /^fake pi-runner answer model=sensenova\/sensenova-6\.8-flash-lite$/);
  assert.match(
    String(lastPromptBody.message),
    /用户 Prompt：\n系统提示：按画布规则回答\n\n用户问题：这个画布是什么？/
  );
  const resultAgent = data.graph.nodes.find((node: any) => node.id === 'root');
  assert.equal(resultAgent?.result, data.result.answer);
  assert.equal('resultFactId' in data.result, false);
  const logsResponse = await fetch(`${baseUrl}/api/query-logs?agentId=root&limit=5`);
  const logs = ((await logsResponse.json()) as any).logs;
  const log = logs.at(-1);
  assert.equal(log.agentId, 'root');
  assert.equal(log.prompt, data.result.prompt);
  assert.equal('resultFactId' in log, false);

  const viaMcp = await callTool('ask_root_agent', { question: '第二个问题？' }, 50);
  assert.equal(viaMcp.ok, true);
  assert.equal(viaMcp.rootAgentId, 'root');
  assert.equal(viaMcp.question, '第二个问题？');
  assert.equal(viaMcp.prompt, '系统提示：按画布规则回答\n\n第二个问题？');
  assert.match(viaMcp.result.answer, /^fake pi-runner answer/);
  assert.ok(viaMcp.result.queryId);
  assert.equal('resultFactId' in viaMcp.result, false);
  nextToolDbs = [-20];
});

test('security: rejects non-local Origin and path traversal on /fn test route', async () => {
  const crossOrigin = await fetch(`${baseUrl}/api/state`, {
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(crossOrigin.status, 403);

  const localOrigin = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:3000' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/list' }),
  });
  assert.equal(localOrigin.status, 200);

  const traversal = await fetch(
    `${baseUrl}/fn/..%2F..%2Fetc%2Fpasswd/agent/test`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }
  );
  assert.equal(traversal.status, 400);
});