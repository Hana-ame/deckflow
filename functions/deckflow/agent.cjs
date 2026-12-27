/**
 * pi-runner function contract: module.exports = { main, testCases }.
 * `main` runs exactly one round through the local pi-runner. The workspace gets
 * the canvas skill (skills/canvas/SKILL.md) and its deferred MCP declaration;
 * the agent decides whether it needs the skill/MCP tools and its own recall dB.
 * The dB of the final recall call that produced the conclusion is authoritative.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_MODEL = 'sensenova/sensenova-6.8-flash-lite';
const DEFAULT_PI_RUNNER_URL = 'http://127.0.0.1:4000';
const DEFAULT_TIMEOUT_MS = 120000;
const ROOM = 'deckflow';

function resolveModelSpec(raw) {
  const spec = String(raw || '').trim() || DEFAULT_MODEL;
  const slash = spec.indexOf('/');
  if (slash <= 0 || slash === spec.length - 1) {
    return { spec, provider: '', model: spec };
  }
  return {
    spec,
    provider: spec.slice(0, slash),
    model: spec.slice(slash + 1),
  };
}

function resolvePiRunnerUrl() {
  return (
    String(process.env.DECKFLOW_PI_RUNNER_URL || DEFAULT_PI_RUNNER_URL).trim() ||
    DEFAULT_PI_RUNNER_URL
  ).replace(/\/+$/, '');
}

function resolveTimeoutMs() {
  const n = Number(process.env.DECKFLOW_PI_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_TIMEOUT_MS;
}

function piRunnerHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  const adminKey = String(process.env.DECKFLOW_PI_RUNNER_ADMIN_KEY || '').trim();
  if (adminKey) headers['X-Pi-Admin-Key'] = adminKey;
  return headers;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function requestJson(url, options = {}, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const text = await response.text();
    let payload = {};
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { raw: text };
      }
    }
    if (!response.ok) {
      const detail =
        payload && typeof payload === 'object'
          ? payload.error || payload.message || JSON.stringify(payload)
          : String(payload);
      throw new Error(`HTTP ${response.status}: ${String(detail).slice(0, 500)}`);
    }
    return payload;
  } catch (error) {
    if (error && error.name === 'AbortError') {
      throw new Error(`request timed out after ${timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

const SKILL_NAME = 'canvas';
const SKILL_SOURCE_DIR = path.resolve(__dirname, '../../skills', SKILL_NAME);

function prepareWorkspace({ nodeId, agentId, baseUrl, isolated }) {
  const root = isolated
    ? path.join(os.tmpdir(), 'deckflow-agent-test')
    : process.env.DECKFLOW_AGENT_WORKSPACE_ROOT ||
      path.join(process.cwd(), 'data', 'agent-workspaces');
  const workspaceDir = path.join(root, nodeId);
  const piDir = path.join(workspaceDir, '.pi');
  const skillDir = path.join(piDir, 'skills', SKILL_NAME);
  const baseMcpUrl = `${String(baseUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '')}/mcp`;
  const mcpUrl = agentId
    ? `${baseMcpUrl}?agentId=${encodeURIComponent(agentId)}`
    : baseMcpUrl;
  fs.mkdirSync(path.dirname(skillDir), { recursive: true });
  fs.cpSync(SKILL_SOURCE_DIR, skillDir, {
    recursive: true,
    filter: (src) => path.basename(src) !== 'mcp.json',
  });

  // MCP lives with the skill, not in the agent prompt or defaultTools. It is
  // mounted with exposure=deferred so tools are only loaded when the skill is used.
  const mcpTemplate = JSON.parse(
    fs.readFileSync(path.join(SKILL_SOURCE_DIR, 'mcp.json'), 'utf8')
  );
  if (mcpTemplate && typeof mcpTemplate === 'object' && mcpTemplate.mcpServers) {
    for (const server of Object.values(mcpTemplate.mcpServers)) {
      if (
        server &&
        typeof server === 'object' &&
        typeof server.url === 'string' &&
        server.url.includes('${DECKFLOW_MCP_URL}')
      ) {
        server.url = server.url.replaceAll('${DECKFLOW_MCP_URL}', mcpUrl);
      }
    }
  }
  fs.writeFileSync(
    path.join(piDir, 'mcp.json'),
    JSON.stringify(mcpTemplate, null, 2),
    'utf8'
  );
  return workspaceDir;
}

async function runThroughPiRunner({ modelSpec, agentId, message, baseUrl, isolated }) {
  const runnerUrl = resolvePiRunnerUrl();
  const timeout = resolveTimeoutMs();
  const nodeId = `run-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const sessionUrl = `${runnerUrl}/pi/admin/sessions/${ROOM}/${nodeId}`;
  const headers = piRunnerHeaders();
  const workspaceDir = prepareWorkspace({ nodeId, agentId, baseUrl, isolated });

  try {
    const body = {
      backend: 'pi',
      // Default base tools stay available; canvas MCP comes from the skill's
      // deferred mcp.json and is loaded only when the skill is needed.
      toolProfile: 'full',
      workdir: workspaceDir,
      model: modelSpec.model,
      message,
    };
    if (modelSpec.provider) body.provider = modelSpec.provider;

    const started = await requestJson(
      `${sessionUrl}/prompt`,
      { method: 'POST', headers, body: JSON.stringify(body) },
      30000
    );
    if (started && started.ok === false) {
      throw new Error(String(started.error || 'pi-runner prompt failed'));
    }

    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      await sleep(150);
      const state = await requestJson(`${sessionUrl}/state`, { headers }, 15000);
      if (!state) throw new Error('pi-runner returned an empty state');
      if (state.ok === false) {
        throw new Error(String(state.error || 'pi-runner state failed'));
      }
      if (state.status === 'error') {
        throw new Error(
          `pi-runner failed${state.error ? `: ${String(state.error).slice(0, 300)}` : ''}`
        );
      }
      if (state.status === 'idle' && Number(state.turnCount) >= 1) {
        const answer = String(state.outputText || '').trim();
        if (!answer) {
          throw new Error(
            `pi-runner finished without output (lastStopReason=${state.lastStopReason || 'none'})`
          );
        }
        return { answer, baseUrl: runnerUrl, room: ROOM, nodeId, workspaceDir };
      }
    }
    throw new Error(
      `pi-runner timed out after ${timeout}ms (model=${modelSpec.spec}, session=${ROOM}/${nodeId})`
    );
  } finally {
    await requestJson(
      `${sessionUrl}/reset`,
      { method: 'POST', headers, body: JSON.stringify({ clearHistory: true }) },
      10000
    ).catch(() => {});
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
}

async function main(input, ctx) {
  const agentId = String(input && input.agentId ? input.agentId : '');
  if (!agentId) throw new Error('input.agentId is required');
  const modelSpec = resolveModelSpec(input && input.model);
  const prompt = String((input && input.prompt) || '');

  const message = [
    `你是事实画布上的单轮 Agent（agentId=${agentId}）。`,
    '按可用 skill 的说明决定是否需要使用工具。只输出最终答案。',
    '',
    '用户 Prompt：',
    prompt,
  ].join('\n');

  const run = await runThroughPiRunner({
    modelSpec,
    agentId,
    message,
    baseUrl: ctx && ctx.baseUrl,
    isolated: Boolean(ctx && ctx.isolated),
  });

  const runState =
    ctx && typeof ctx.getAgentRunState === 'function'
      ? ctx.getAgentRunState(agentId)
      : { db: null, calls: [] };
  const db = runState.db === null || runState.db === undefined ? null : Number(runState.db);
  const calls = Array.isArray(runState.calls) ? runState.calls : [];

  return {
    agentId,
    model: modelSpec.spec,
    prompt,
    db,
    singleRound: true,
    runner: 'pi-runner',
    piRunner: {
      baseUrl: run.baseUrl,
      room: run.room,
      nodeId: run.nodeId,
      backend: 'pi',
      provider: modelSpec.provider,
      model: modelSpec.model,
      toolProfile: 'full',
    },
    answer: run.answer,
    facts: calls.length ? calls[calls.length - 1].factIds : [],
    recallLimit: db === null ? null : 1 + 2 * Math.floor(-db / 10),
    toolCalls: calls.map((call) => ({
      tool: 'recall_facts',
      arguments: { agentId, db: call.db },
      returned: call.factIds.length,
    })),
  };
}

const testCases = [
  {
    name: 'single round via canvas MCP tool',
    input: {
      agentId: 'agent-seed',
      model: DEFAULT_MODEL,
      prompt: '这个画布的规则和用法是什么？',
    },
  },
  {
    name: 'single round for another prompt',
    input: {
      agentId: 'agent-seed',
      model: DEFAULT_MODEL,
      prompt: 'hover 时会发生什么？',
    },
  },
  {
    name: 'agent changes tool dB to -20 dB',
    input: {
      agentId: 'agent-seed',
      model: DEFAULT_MODEL,
      prompt: '请用 -20 dB 召回本画布的说明卡片。',
    },
  },
];

module.exports = { main, testCases };