import { normalizeDbm, recallFacts } from './sourceField';
import type { FieldGraph, RecalledFact } from './sourceField';

export interface LocalToolCallLog {
  tool: string;
  arguments: Record<string, unknown>;
  returned: number;
  limit: number;
  addedEdges: number;
  updatedEdges: number;
  isolatedNodeIds: string[];
}

export interface LocalAgentRunResult {
  agentId: string;
  model: string;
  prompt: string;
  dbm: number;
  singleRound: boolean;
  answer: string;
  facts: RecalledFact[];
  recallLimit: number;
  degreeLimit: number;
  isolatedNodeIds: string[];
  toolCalls: LocalToolCallLog[];
}

function truncate(text: string, maxLength: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > maxLength ? `${clean.slice(0, maxLength - 1)}…` : clean;
}

/**
 * Static-hosting fallback (e.g. GitHub Pages) mirroring functions/sourcefield/agent.cjs.
 * It also runs exactly one round and recalls facts only through recallFacts().
 */
export function runAgentLocally(
  graph: FieldGraph,
  input: { agentId: string; model?: string; prompt?: string; dbm?: number }
): { result: LocalAgentRunResult; graph: FieldGraph } {
  const dbm = normalizeDbm(input.dbm);
  const model = input.model?.trim() || 'pi-runner/local';
  const prompt = input.prompt?.trim() || '';
  const recall = recallFacts(graph, {
    agentId: input.agentId,
    query: prompt,
    dbm,
  });
  const facts = recall.facts;
  const lines = facts.length
    ? facts.map((fact, index) => `${index + 1}. ${truncate(fact.text, 140)}`)
    : ['（没有召回到事实）'];
  const answer = [
    `[${model}] 单轮执行完成 · ${dbm} dBm（召回上限 ${recall.limit}，度数上限 ${recall.degreeLimit}）`,
    ...lines,
  ].join('\n');

  return {
    graph: recall.graph,
    result: {
      agentId: input.agentId,
      model,
      prompt,
      dbm,
      singleRound: true,
      answer,
      facts,
      recallLimit: recall.limit,
      degreeLimit: recall.degreeLimit,
      isolatedNodeIds: recall.isolatedNodeIds,
      toolCalls: [
        {
          tool: 'recall_facts',
          arguments: { agentId: input.agentId, query: prompt, dbm },
          returned: facts.length,
          limit: recall.limit,
          addedEdges: recall.addedEdges,
          updatedEdges: recall.updatedEdges,
          isolatedNodeIds: recall.isolatedNodeIds,
        },
      ],
    },
  };
}