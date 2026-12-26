import { appendAgentResultFact, recallFacts } from './sourceField';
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
  resultFactId: string;
}

// 调阅强度由 agent 的 tool 调用自己指定（可改），画布 UI 与 agent input 都不携带 dBm。
const DEFAULT_TOOL_DBM = -10;

function normalizeToolDbm(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_TOOL_DBM;
  const clamped = Math.max(-60, Math.min(0, n));
  return Math.floor(clamped / 10) * 10;
}

// Static fallback mirrors the pi-runner function: the agent may choose another
// dBm in its tool call, e.g. prompt mentions "-20 dBm" or "dBm=-20".
function resolveToolDbm(prompt: string): number {
  const match =
    prompt.match(/(-?\d+)\s*dBm/i) || prompt.match(/dBm\s*[:=：]?\s*(-?\d+)/i);
  return match ? normalizeToolDbm(match[1]) : DEFAULT_TOOL_DBM;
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
  input: { agentId: string; model?: string; prompt?: string }
): { result: LocalAgentRunResult; graph: FieldGraph } {
  const model = input.model?.trim() || 'pi-runner/local';
  const prompt = input.prompt?.trim() || '';
  const toolDbm = resolveToolDbm(prompt);
  const toolCallArgs = {
    agentId: input.agentId,
    query: prompt,
    dbm: toolDbm,
  };
  const recall = recallFacts(graph, {
    agentId: input.agentId,
    query: prompt,
    dbm: toolDbm,
  });
  const facts = recall.facts;
  const lines = facts.length
    ? facts.map((fact, index) => `${index + 1}. ${truncate(fact.text, 140)}`)
    : ['（没有召回到事实）'];
  const answer = [
    `[${model}] 单轮执行完成 · tool dBm=${toolDbm}（召回上限 ${recall.limit}，度数上限 ${recall.degreeLimit}）`,
    ...lines,
  ].join('\n');

  // Agent output is another fact box (text node with origin=result) on the canvas.
  const withResultFact = appendAgentResultFact(recall.graph, {
    agentId: input.agentId,
    text: answer,
    dbm: toolDbm,
  });

  return {
    graph: withResultFact.graph,
    result: {
      agentId: input.agentId,
      model,
      prompt,
      dbm: toolDbm,
      singleRound: true,
      answer,
      facts,
      recallLimit: recall.limit,
      degreeLimit: recall.degreeLimit,
      isolatedNodeIds: recall.isolatedNodeIds,
      toolCalls: [
        {
          tool: 'recall_facts',
          arguments: toolCallArgs,
          returned: facts.length,
          limit: recall.limit,
          addedEdges: recall.addedEdges,
          updatedEdges: recall.updatedEdges,
          isolatedNodeIds: recall.isolatedNodeIds,
        },
      ],
      resultFactId: withResultFact.node.id,
    },
  };
}