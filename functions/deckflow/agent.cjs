/**
 * pi-runner function contract: module.exports = { main, testCases }.
 * `main` runs exactly one round: recall facts through MCP, then run pi once.
 * The agent's tool call specifies its own dBm retrieval strength.
 */
const { spawn } = require('node:child_process');
const os = require('node:os');

const DEFAULT_TOOL_DBM = -10;
const DEFAULT_MODEL = 'sensenova/sensenova-6.8-flash-lite';
const DEFAULT_TIMEOUT_MS = 120000;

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

function resolvePiInvocation(args) {
  const rawBin = String(process.env.DECKFLOW_PI_BIN || 'pi').trim() || 'pi';
  if (/\.(?:c|m)?js$/i.test(rawBin)) {
    return { command: process.execPath, args: [rawBin, ...args] };
  }
  return { command: rawBin, args };
}

function resolveTimeoutMs() {
  const n = Number(process.env.DECKFLOW_PI_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_TIMEOUT_MS;
}

function truncate(text, maxLength) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > maxLength ? clean.slice(0, maxLength - 1) + '…' : clean;
}

async function runPiOnce(modelSpec, prompt, systemPrompt) {
  const args = [
    '-p',
    '--no-session',
    '--no-tools',
    '--no-mcp',
    '--no-extensions',
    '--no-skills',
    '--no-prompt-templates',
    '--no-context-files',
    '--no-approve',
    '--thinking',
    'off',
  ];
  if (modelSpec.provider) args.push('--provider', modelSpec.provider);
  args.push(
    '--model',
    modelSpec.model,
    '--append-system-prompt',
    systemPrompt,
    '--',
    prompt
  );

  const invocation = resolvePiInvocation(args);
  const timeout = resolveTimeoutMs();

  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const maxBuffer = 8 * 1024 * 1024;

    const child = spawn(invocation.command, invocation.args, {
      cwd: os.tmpdir(),
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const finish = (error, answer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(answer);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeout);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.length > maxBuffer) {
        child.kill('SIGKILL');
        finish(new Error('pi output exceeded 8MB'));
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-8192);
    });
    child.on('error', (error) => {
      if (error && error.code === 'ENOENT') {
        finish(
          new Error(
            'pi CLI not found; install @earendil-works/pi-coding-agent or set DECKFLOW_PI_BIN'
          )
        );
        return;
      }
      finish(
        new Error(
          `pi execution failed (model=${modelSpec.spec}): ${String(error.message || error)}`
        )
      );
    });
    child.on('close', (code, signal) => {
      if (timedOut) {
        finish(
          new Error(
            `pi execution timed out after ${timeout}ms (model=${modelSpec.spec})`
          )
        );
        return;
      }
      if (code !== 0) {
        const detail = (stderr || stdout).trim().slice(0, 800);
        finish(
          new Error(
            `pi execution failed (model=${modelSpec.spec}, code=${code}, signal=${signal || 'none'}): ${detail || 'no output'}`
          )
        );
        return;
      }
      const answer = stdout.trim();
      if (!answer) {
        finish(new Error('pi returned an empty answer'));
        return;
      }
      finish(null, answer);
    });
  });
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
  const systemPrompt = [
    '你是 DeckFlow 画布上的单轮 Agent。',
    `本轮已通过 MCP recall_facts 召回事实（dBm=${toolDbm}，召回上限 ${recall.limit}）：`,
    ...lines,
    '只根据用户 Prompt 和以上事实作答，不要调用工具。',
  ].join('\n');

  const answer = await runPiOnce(modelSpec, prompt, systemPrompt);

  return {
    agentId,
    model: modelSpec.spec,
    prompt,
    dbm: toolDbm,
    singleRound: true,
    answer,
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