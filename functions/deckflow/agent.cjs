/**
 * pi-runner function contract: module.exports = { main, testCases }.
 * `main` runs exactly one round using only its prompt plus MCP tool calls.
 * The agent's tool call specifies its own dBm retrieval strength.
 */
const DEFAULT_TOOL_DBM = -10;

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

function truncate(text, maxLength) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > maxLength ? clean.slice(0, maxLength - 1) + '…' : clean;
}

async function main(input, ctx) {
  const agentId = String(input && input.agentId ? input.agentId : '');
  if (!agentId) throw new Error('input.agentId is required');
  const model = String((input && input.model) || 'pi-runner/local');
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
  const answer = [
    `[${model}] 单轮执行完成 · tool dBm=${toolDbm}（召回上限 ${recall.limit}）`,
    ...lines,
  ].join('\n');

  return {
    agentId,
    model,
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
      model: 'pi-runner/local',
      prompt: 'DeckFlow 的强度规则是什么？',
    },
  },
  {
    name: 'single round for another prompt',
    input: {
      agentId: 'agent-seed',
      model: 'pi-runner/local',
      prompt: 'hover 时会发生什么？',
    },
  },
  {
    name: 'agent changes tool dBm to -20 dBm',
    input: {
      agentId: 'agent-seed',
      model: 'pi-runner/local',
      prompt: '请用 -20 dBm 召回 DeckFlow 的强度规则。',
    },
  },
];

module.exports = { main, testCases };