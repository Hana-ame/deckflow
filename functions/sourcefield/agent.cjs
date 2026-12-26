/**
 * pi-runner function contract: module.exports = { main, testCases }.
 * `main` runs exactly one round using only its prompt plus MCP tool calls.
 * Facts are never concatenated into the prompt by the runner; they arrive
 * only through ctx.mcpCall('recall_facts', ...), and the tool call itself
 * specifies the dBm retrieval strength.
 */
const TOOL_DBM = -10;

function truncate(text, maxLength) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > maxLength ? clean.slice(0, maxLength - 1) + '…' : clean;
}

async function main(input, ctx) {
  const agentId = String(input && input.agentId ? input.agentId : '');
  if (!agentId) throw new Error('input.agentId is required');
  const model = String((input && input.model) || 'pi-runner/local');
  const prompt = String((input && input.prompt) || '');

  // 调阅强度由 tool 调用自己指定；画布 UI 不传 dBm。
  const toolCallArgs = {
    agentId,
    query: prompt,
    dbm: TOOL_DBM,
  };
  const recall = await ctx.mcpCall('recall_facts', toolCallArgs);

  const facts = Array.isArray(recall.facts) ? recall.facts : [];
  const lines = facts.length
    ? facts.map((fact, index) => `${index + 1}. ${truncate(fact.text, 140)}`)
    : ['（没有召回到事实）'];
  const answer = [
    `[${model}] 单轮执行完成 · tool dBm=${TOOL_DBM}（召回上限 ${recall.limit}，度数上限 ${recall.degreeLimit}）`,
    ...lines,
  ].join('\n');

  return {
    agentId,
    model,
    prompt,
    dbm: TOOL_DBM,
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
];

module.exports = { main, testCases };