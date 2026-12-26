import { Bot, FileText, Loader2, Play, Plus, Trash2 } from 'lucide-react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addManualNode,
  cloneGraph,
  createInitialGraph,
  isFieldGraph,
} from './engine/sourceField';
import { runAgentLocally } from './engine/localRunner';
import type { FieldEdge, FieldGraph, FieldNode, RecalledFact } from './engine/sourceField';

const STORAGE_KEY = 'sourcefield.graph.v3';
const TEXT_WIDTH = 340;
const AGENT_WIDTH = 380;
const TEXT_PORT_Y = 84;
const AGENT_PORT_Y = 108;

interface AgentRunResult {
  dbm: number;
  answer?: string;
  facts?: RecalledFact[];
  resultFactId?: string;
  isolatedNodeIds?: string[];
}

function loadInitialGraph(): FieldGraph {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null') as unknown;
    if (isFieldGraph(parsed) && parsed.nodes.length > 0) return cloneGraph(parsed);
  } catch {
    // broken local storage -> fresh graph
  }
  return createInitialGraph();
}

function edgePath(from: FieldNode, to: FieldNode) {
  const x1 = from.x + TEXT_WIDTH;
  const y1 = from.y + TEXT_PORT_Y;
  const x2 = to.x;
  const y2 = to.y + AGENT_PORT_Y;
  const bend = Math.max(60, Math.abs(x2 - x1) * 0.4);
  return {
    d: `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`,
    labelX: (x1 + x2) / 2,
    labelY: (y1 + y2) / 2 - 8,
  };
}

export default function App() {
  const [graph, setGraph] = useState<FieldGraph>(() => loadInitialGraph());
  const graphRef = useRef(graph);
  graphRef.current = graph;

  const [hovered, setHovered] = useState<string | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [apiOnline, setApiOnline] = useState<boolean | null>(null);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => setMessage(''), 3000);
    return () => window.clearTimeout(timer);
  }, [message]);

  // Shared SQLite DB is the source of truth when a backend exists.
  useEffect(() => {
    let cancelled = false;
    fetch('/api/state')
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok || !data?.ok || !isFieldGraph(data.graph)) {
          throw new Error('state unavailable');
        }
        if (cancelled) return;
        const next = cloneGraph(data.graph);
        graphRef.current = next;
        setGraph(next);
        setApiOnline(true);
      })
      .catch(() => {
        if (!cancelled) setApiOnline(false);
      })
      .finally(() => {
        if (!cancelled) setHydrated(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(graph));
    } catch {
      // ignore quota errors
    }
    if (apiOnline === false) return;
    const timer = window.setTimeout(() => {
      fetch('/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ graph }),
      })
        .then((response) => setApiOnline(response.ok))
        .catch(() => setApiOnline(false));
    }, 250);
    return () => window.clearTimeout(timer);
  }, [graph, hydrated, apiOnline]);

  const updateNode = useCallback((nodeId: string, patch: Partial<FieldNode>) => {
    setGraph((current) => ({
      ...current,
      nodes: current.nodes.map((node) =>
        node.id === nodeId ? { ...node, ...patch } : node
      ),
    }));
  }, []);

  const deleteNode = useCallback((nodeId: string) => {
    setGraph((current) => ({
      ...current,
      nodes: current.nodes.filter((node) => node.id !== nodeId),
      edges: current.edges.filter((edge) => edge.from !== nodeId && edge.to !== nodeId),
    }));
    setHovered((current) => (current === nodeId ? null : current));
  }, []);

  const addNode = useCallback((type: 'text' | 'agent') => {
    const { graph: next } = addManualNode(graphRef.current, type);
    graphRef.current = next;
    setGraph(next);
  }, []);

  const beginDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, node: FieldNode) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const startClientX = event.clientX;
      const startClientY = event.clientY;
      const startX = node.x;
      const startY = node.y;

      const onMove = (ev: PointerEvent) => {
        const x = Math.max(12, Math.round(startX + ev.clientX - startClientX));
        const y = Math.max(12, Math.round(startY + ev.clientY - startClientY));
        setGraph((current) => ({
          ...current,
          nodes: current.nodes.map((item) => (item.id === node.id ? { ...item, x, y } : item)),
        }));
      };
      const stop = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', stop);
        window.removeEventListener('pointercancel', stop);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', stop);
      window.addEventListener('pointercancel', stop);
    },
    []
  );

  const runAgent = useCallback(async (agent: FieldNode) => {
    if (!agent.prompt?.trim()) {
      setMessage('先写 Prompt');
      return;
    }
    setRunning(agent.id);
    try {
      const input = {
        agentId: agent.id,
        model: agent.model?.trim() || 'pi-runner/local',
        prompt: agent.prompt.trim(),
      };

      let nextGraph: FieldGraph | null = null;
      let result: AgentRunResult | null = null;
      let serverError = '';

      if (apiOnline !== false) {
        try {
          const synced = await fetch('/api/sync', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ graph: graphRef.current }),
          });
          if (!synced.ok) throw new Error('sync failed');
          const response = await fetch('/fn/sourcefield/agent', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ input }),
          });
          if ((response.headers.get('content-type') || '').includes('application/json')) {
            const data = (await response.json()) as {
              ok?: boolean;
              error?: string;
              result?: AgentRunResult;
              graph?: FieldGraph;
            };
            if (data.ok && data.graph && data.result) {
              nextGraph = data.graph;
              result = data.result;
              setApiOnline(true);
            } else {
              serverError = data.error || '运行失败';
            }
          }
        } catch {
          // no backend (static hosting) -> local runner below
        }
      }

      if (serverError) throw new Error(serverError);
      if (!nextGraph || !result) {
        const local = runAgentLocally(graphRef.current, input);
        nextGraph = local.graph;
        result = local.result;
        setApiOnline(false);
      }

      graphRef.current = nextGraph;
      setGraph(nextGraph);
      setMessage(`完成 · dBm ${result.dbm}${result.resultFactId ? ' · 新结果已入文本框' : ''}`);
    } catch (error) {
      setMessage(`运行失败：${String(error)}`);
    } finally {
      setRunning(null);
    }
  }, [apiOnline]);

  const hoveredEdges = useMemo(
    () =>
      hovered
        ? graph.edges.filter((edge) => edge.from === hovered || edge.to === hovered)
        : ([] as FieldEdge[]),
    [graph.edges, hovered]
  );

  const relatedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const edge of hoveredEdges) {
      ids.add(edge.from);
      ids.add(edge.to);
    }
    return ids;
  }, [hoveredEdges]);

  return (
    <main className="relative h-screen w-screen overflow-hidden bg-[#0b0d12] text-[#e6edf7]">
      <div
        className="pointer-events-none absolute inset-0 opacity-20"
        style={{
          backgroundImage: 'radial-gradient(#334155 1px, transparent 1px)',
          backgroundSize: '24px 24px',
        }}
      />

      <header className="absolute left-0 right-0 top-0 z-30 flex items-center justify-between px-4 py-3">
        <span className="text-sm font-semibold tracking-wide text-white/85">源场</span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => addNode('text')}
            className="flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-xs text-white/75 hover:bg-white/10 cursor-pointer"
          >
            <Plus size={13} /> 文本
          </button>
          <button
            type="button"
            onClick={() => addNode('agent')}
            className="flex items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-xs text-white/75 hover:bg-white/10 cursor-pointer"
          >
            <Plus size={13} /> Agent
          </button>
        </div>
      </header>

      <svg className="pointer-events-none absolute inset-0 z-10 h-full w-full overflow-visible">
        {hoveredEdges.map((edge) => {
          const from = graph.nodes.find((node) => node.id === edge.from);
          const to = graph.nodes.find((node) => node.id === edge.to);
          if (!from || !to) return null;
          const path = edgePath(from, to);
          return (
            <g key={edge.id} data-latent-edge={edge.id}>
              <path
                d={path.d}
                fill="none"
                stroke="#7dd3fc"
                strokeWidth="1.5"
                strokeDasharray="6 5"
              />
              <text
                x={path.labelX}
                y={path.labelY}
                textAnchor="middle"
                fontSize="11"
                fill="#7dd3fc"
                stroke="#0b0d12"
                strokeWidth="4"
                paintOrder="stroke"
              >
                {edge.dbm} dBm
              </text>
            </g>
          );
        })}
      </svg>

      {graph.nodes.map((node) => {
        const isActive = hovered === node.id;
        const isRelated = hovered !== null && relatedIds.has(node.id);
        const isDimmed = hovered !== null && !isRelated;
        const highlighted = isActive || isRelated;

        if (node.type === 'text') {
          return (
            <div
              key={node.id}
              data-source-node={node.id}
              data-node-type="text"
              onMouseEnter={() => setHovered(node.id)}
              onMouseLeave={() => setHovered((current) => (current === node.id ? null : current))}
              className={`absolute z-20 rounded-xl border bg-[#121722] shadow-xl transition-opacity ${
                highlighted ? 'border-sky-400/70' : 'border-white/10'
              } ${isDimmed ? 'opacity-30' : ''}`}
              style={{ left: node.x, top: node.y, width: TEXT_WIDTH }}
            >
              <div
                onPointerDown={(event) => beginDrag(event, node)}
                className="flex cursor-move select-none items-center justify-between border-b border-white/10 px-3 py-2"
              >
                <span className="flex items-center gap-1.5 text-xs font-medium text-white/85">
                  <FileText size={13} className="text-sky-300" /> 文本
                </span>
                <button
                  type="button"
                  title="删除"
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    deleteNode(node.id);
                  }}
                  className="text-white/30 hover:text-rose-300 cursor-pointer"
                >
                  <Trash2 size={12} />
                </button>
              </div>
              <textarea
                aria-label="文本"
                value={node.text ?? ''}
                onChange={(event) => updateNode(node.id, { text: event.target.value })}
                rows={4}
                placeholder="事实…"
                className="block w-full resize-none bg-transparent px-3 py-2.5 text-[13px] leading-5 text-white/85 outline-none placeholder:text-white/25"
              />
              <span
                className="pointer-events-none absolute h-2.5 w-2.5 rounded-full border border-sky-300 bg-[#0b0d12]"
                style={{ right: -5, top: TEXT_PORT_Y - 5 }}
              />
            </div>
          );
        }

        const isRunning = running === node.id;
        return (
          <div
            key={node.id}
            data-source-node={node.id}
            data-node-type="agent"
            onMouseEnter={() => setHovered(node.id)}
            onMouseLeave={() => setHovered((current) => (current === node.id ? null : current))}
            className={`absolute z-20 rounded-xl border bg-[#121722] shadow-xl transition-opacity ${
              highlighted ? 'border-sky-400/70' : 'border-white/10'
            } ${isDimmed ? 'opacity-30' : ''}`}
            style={{ left: node.x, top: node.y, width: AGENT_WIDTH }}
          >
            <div
              onPointerDown={(event) => beginDrag(event, node)}
              className="flex cursor-move select-none items-center justify-between border-b border-white/10 px-3 py-2"
            >
              <span className="flex items-center gap-1.5 text-xs font-medium text-white/85">
                <Bot size={13} className="text-violet-300" /> Agent
              </span>
              <button
                type="button"
                title="删除"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  deleteNode(node.id);
                }}
                className="text-white/30 hover:text-rose-300 cursor-pointer"
              >
                <Trash2 size={12} />
              </button>
            </div>
            <div className="space-y-2 p-3">
              <input
                aria-label="pi-runner 跑法"
                value={node.model ?? ''}
                onChange={(event) => updateNode(node.id, { model: event.target.value })}
                placeholder="pi-runner 跑法"
                className="w-full rounded-md border border-white/10 bg-black/20 px-2.5 py-1.5 text-xs text-white/85 outline-none placeholder:text-white/25 focus:border-violet-400/60"
              />
              <textarea
                aria-label="Prompt"
                value={node.prompt ?? ''}
                onChange={(event) => updateNode(node.id, { prompt: event.target.value })}
                rows={3}
                placeholder="Prompt"
                className="w-full resize-none rounded-md border border-white/10 bg-black/20 px-2.5 py-2 text-xs leading-5 text-white/85 outline-none placeholder:text-white/25 focus:border-violet-400/60"
              />
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={running !== null}
                  onClick={() => void runAgent(node)}
                  className="flex items-center gap-1.5 rounded-md bg-violet-500/80 px-3 py-1.5 text-xs font-medium text-white hover:bg-violet-500 disabled:opacity-50 cursor-pointer"
                >
                  {isRunning ? (
                    <Loader2 size={12} className="animate-spin" />
                  ) : (
                    <Play size={12} fill="currentColor" />
                  )}
                  {isRunning ? '执行中' : '执行'}
                </button>
              </div>
            </div>
            <span
              className="pointer-events-none absolute h-2.5 w-2.5 rounded-full border border-violet-300 bg-[#0b0d12]"
              style={{ left: -5, top: AGENT_PORT_Y - 5 }}
            />
          </div>
        );
      })}

      {message && (
        <div className="pointer-events-none absolute bottom-4 left-1/2 z-30 -translate-x-1/2 rounded-md border border-white/10 bg-black/70 px-3 py-1.5 text-xs text-white/80 backdrop-blur">
          {message}
        </div>
      )}
    </main>
  );
}