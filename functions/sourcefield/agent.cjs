/**
 * pi-runner function contract: module.exports = { main, testCases }.
 * `main` runs exactly one round using only its prompt plus MCP tool calls.
 * Facts are never concatenated into the prompt by the runner; they arrive
 * only through ctx.mcpCall('recall_facts', ...), and the agent's tool call
 * itself specifies (and may change) the dBm retrieval strength.
 */
const DEFAULT_TOOL_DBM = -10;

function normalizeDbm(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_TOOL_DBM;
  const clamped = Math.max(-60, Math.min(0, n));
  return Math.floor(clamped / 10) * 10;
}

// The agent may choose a different dBm in its tool call; a prompt mentioning
// e.g. "-20 dBm" or "dBm=-20" selects that strength for this run.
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
  // 调阅强度由 agent 的 tool 调用指定（可改）；画布 UI 不传 dBm。
  const toolCallArgs = {
    agentId,
    query: prompt,
    dbm: toolDbm,
  };
  const recall = await ctx.mcpCall('recall_facts', toolCallArgs);

  const facts = Array.isArray(recall.facts) ? recall.facts : [];
  const lines = facts.length
    ? facts.map((fact, index) => `${index + 1}. ${truncate(fact.text, 140)}`)
    : ['（没有召回到事实）'];
  const answer = [
    `[${model}] 单轮执行完成 · tool dBm=${toolDbm}（召回上限 ${recall.limit}，度数上限 ${recall.degreeLimit}）`,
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
    degreeLimit: recall.degreeLimit,
    isolatedNodeIds: recall.isolatedNodeIds || [],
    toolCalls: [
      {
        tool: 'recall_facts',
        arguments: toolCallArgs,
        returned: facts.length,
        limit: recall.limit,
        addedEdges: recall.addedEdges,
        updatedEdges: recall.updatedEdges,
        isolatedNodeIds: recall.isolatedNodeIds || [],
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
      prompt: 'SourceField 的强度规则是什么？',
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
      prompt: '请用 -20 dBm 召回 SourceField 的强度规则。',
    },
  },
];

module.exports = { main, testCases };