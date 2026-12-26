/**
 * pi-runner function contract: module.exports = { main, testCases }.
 * `main` runs exactly one round: recall facts through MCP, then run pi through pi-runner.
 * The agent's tool call specifies its own dBm retrieval strength.
 */
const crypto = require('node:crypto');

const DEFAULT_TOOL_DBM = -10;
const DEFAULT_MODEL = 'sensenova/sensenova-6.8-flash-lite';
const DEFAULT_PI_RUNNER_URL = 'http://127.0.0.1:4000';
const DEFAULT_TIMEOUT_MS = 120000;
const ROOM = 'deckflow';

function normalizeDbm(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_TOOL_DBM;
  const clamped = Math.max(-60, Math.min(0, n));
  return Math.floor(clamped / 10) * 10;
}

function resolveToolDbm(prompt) {
  const text = String(prompt || '');
  const match =
    text.match(/(-?\d+)\s*dBm/i) || text.match(/dBm\s*[:=：]?\s*(-?\d+)/i);
  return match ? normalizeDbm(match[1]) : DEFAULT_TOOL_DBM;
}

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

function truncate(text, maxLength) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > maxLength ? clean.slice(0, maxLength - 1) + '…' : clean;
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

async function runThroughPiRunner(modelSpec, message) {
  const baseUrl = resolvePiRunnerUrl();
  const timeout = resolveTimeoutMs();
  const nodeId = `run-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const sessionUrl = `${baseUrl}/pi/admin/sessions/${ROOM}/${nodeId}`;
  const headers = piRunnerHeaders();

  try {
    const body = {
      backend: 'pi',
      toolProfile: 'none',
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
      if (!state || state.ok === false) continue;
      if (state.status === 'idle' && Number(state.turnCount) >= 1) {
        const answer = String(state.outputText || '').trim();
        if (!answer) {
          throw new Error(
            `pi-runner finished without output (lastStopReason=${state.lastStopReason || 'none'})`
          );
        }
        return { answer, baseUrl, room: ROOM, nodeId };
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
  }
}

async function main(input, ctx) {
  const agentId = String(input && input.agentId ? input.agentId : '');
  if (!agentId) throw new Error('input.agentId is required');
  const modelSpec = resolveModelSpec(input && input.model);
  const prompt = String((input && input.prompt) || '');

  const toolDbm = resolveToolDbm(prompt);
  const toolCallArgs = { agentId, dbm: toolDbm };
  const recall = await ctx.mcpCall('recall_facts', toolCallArgs);

  const facts = Array.isArray(recall.facts) ? recall.facts : [];
  const lines = facts.length
    ? facts.map(
        (fact, index) =>
          `${index + 1}. [${fact.type}] ${truncate(fact.text, 140)}`
      )
    : ['（没有召回到卡片）'];
  const message = [
    '你是 DeckFlow 画布上的单轮 Agent。',
    `本轮已通过 MCP recall_facts 召回事实（dBm=${toolDbm}，召回上限 ${recall.limit}）：`,
    ...lines,
    '只根据用户 Prompt 和以上事实作答。不要调用工具，只输出最终答案。',
    '',
    '用户 Prompt：',
    prompt,
  ].join('\n');

  const run = await runThroughPiRunner(modelSpec, message);

  return {
    agentId,
    model: modelSpec.spec,
    prompt,
    dbm: toolDbm,
    singleRound: true,
    runner: 'pi-runner',
    piRunner: {
      baseUrl: run.baseUrl,
      room: run.room,
      nodeId: run.nodeId,
      backend: 'pi',
      provider: modelSpec.provider,
      model: modelSpec.model,
      toolProfile: 'none',
    },
    answer: run.answer,
    facts,
    recallLimit: recall.limit,
    toolCalls: [
      {
        tool: 'recall_facts',
        arguments: toolCallArgs,
        returned: facts.length,
      },
    ],
  };
}

const testCases = [
  {
    name: 'single round with tool-specified dBm',
    input: {
      agentId: 'agent-seed',
      model: DEFAULT_MODEL,
      prompt: 'DeckFlow 的强度规则是什么？',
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
    name: 'agent changes tool dBm to -20 dBm',
    input: {
      agentId: 'agent-seed',
      model: DEFAULT_MODEL,
      prompt: '请用 -20 dBm 召回 DeckFlow 的强度规则。',
    },
  },
];

module.exports = { main, testCases };