/**
 * pi-runner function contract: module.exports = { main, testCases }.
 * `main` runs exactly one round using only its prompt plus MCP tool calls.
 * Facts are never concatenated into the prompt by the runner; they arrive
 * only through ctx.mcpCall('recall_facts', ...).
 */
function truncate(text, maxLength) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > maxLength ? clean.slice(0, maxLength - 1) + '…' : clean;
}

async function main(input, ctx) {
  const agentId = String(input && input.agentId ? input.agentId : '');
  if (!agentId) throw new Error('input.agentId is required');
  const model = String((input && input.model) || 'pi-runner/local');
  const prompt = String((input && input.prompt) || '');
  const dbm = Number.isFinite(Number(input && input.dbm)) ? Number(input.dbm) : -10;

  const recall = await ctx.mcpCall('recall_facts', {
    agentId,
    query: prompt,
    dbm,
  });

  const facts = Array.isArray(recall.facts) ? recall.facts : [];
  const lines = facts.length
    ? facts.map((fact, index) => `${index + 1}. ${truncate(fact.text, 140)}`)
    : ['（没有召回到事实）'];
  const answer = [
    `[${model}] 单轮执行完成 · ${dbm} dBm（召回上限 ${recall.limit}，度数上限 ${recall.degreeLimit}）`,
    ...lines,
  ].join('\n');

  return {
    agentId,
    model,
    prompt,
    dbm,
    singleRound: true,
    answer,
    facts,
    recallLimit: recall.limit,
    degreeLimit: recall.degreeLimit,
    isolatedNodeIds: recall.isolatedNodeIds || [],
    toolCalls: [
      {
        tool: 'recall_facts',
        arguments: { agentId, query: prompt, dbm },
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
    name: 'single round with default tools',
    input: {
      agentId: 'agent-seed',
      model: 'pi-runner/local',
      prompt: 'SourceField 的强度规则是什么？',
      dbm: -10,
    },
  },
  {
    name: 'strict 0 dBm recall',
    input: {
      agentId: 'agent-seed',
      model: 'pi-runner/local',
      prompt: '强度规则',
      dbm: 0,
    },
  },
];

module.exports = { main, testCases };