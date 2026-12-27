import { Bot, FileText, Loader2, Play, Plus, Trash2 } from 'lucide-react';
import type { ChangeEvent, PointerEvent as ReactPointerEvent } from 'react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  addManualNode,
  cloneGraph,
  createInitialGraph,
  hideHiddenBrand,
  isFieldGraph,
} from './engine/deckflow';
import type { FieldEdge, FieldGraph, FieldNode } from './engine/deckflow';

const TEXT_WIDTH = 340;
const AGENT_WIDTH = 380;
const TEXT_PORT_Y = 84;
const AGENT_PORT_Y = 108;

interface AgentRunResult {
  db: number;
  answer?: string;
}

function nodeWidth(node: FieldNode): number {
  return node.type === 'text' ? TEXT_WIDTH : AGENT_WIDTH;
}

function nodePortY(node: FieldNode): number {
  return node.type === 'text' ? TEXT_PORT_Y : AGENT_PORT_Y;
}

function edgePath(from: FieldNode, to: FieldNode) {
  const x1 = from.x + nodeWidth(from);
  const y1 = from.y + nodePortY(from);
  const x2 = to.x;
  const y2 = to.y + nodePortY(to);
  const bend = Math.max(60, Math.abs(x2 - x1) * 0.4);
  return {
    d: `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`,
    labelX: (x1 + x2) / 2,
    labelY: (y1 + y2) / 2 - 8,
  };
}

function AutoHeightTextarea({
  ariaLabel,
  value,
  onChange,
  placeholder,
  className,
}: {
  ariaLabel: string;
  value: string;
  onChange: (event: ChangeEvent<HTMLTextAreaElement>) => void;
  placeholder?: string;
  className?: string;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [value]);
  return (
    <textarea
      ref={ref}
      aria-label={ariaLabel}
      value={value}
      onChange={onChange}
      rows={2}
      placeholder={placeholder}
      className={`overflow-hidden ${className ?? ''}`}
    />
  );
}

function AgentResult({ agentId, text }: { agentId: string; text: string }) {
  const lines = hideHiddenBrand(text).split(/\r?\n/);
  return (
    <div
      data-agent-result={agentId}
      className="max-h-72 overflow-auto whitespace-pre-wrap border-t border-white/10 pt-2 text-xs leading-5 text-white/75"
    >
      {lines.map((raw, index) => {
        const line = raw.replace(/\*\*/g, '').trimEnd();
        if (!line.trim()) return <div key={index} className="h-1.5" />;
        const heading = line.trim().match(/^#{1,6}\s+(.+)$/);
        if (heading) {
          return (
            <div key={index} className="mt-1.5 font-medium text-white/90 first:mt-0">
              {heading[1]}
            </div>
          );
        }
        if (/^\s*[-*]\s+/.test(line)) {
          return (
            <div key={index} className="pl-2">
              · {line.replace(/^\s*[-*]\s+/, '')}
            </div>
          );
        }
        return <div key={index}>{line}</div>;
      })}
    </div>
  );
}

export default function App() {
  const [graph, setGraph] = useState<FieldGraph>(() => createInitialGraph());
  const graphRef = useRef(graph);
  graphRef.current = graph;
  const mainRef = useRef<HTMLElement>(null);

  const [viewport, setViewport] = useState({ x: 0, y: 0, zoom: 1 });
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const [hovered, setHovered] = useState<string | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const [apiOnline, setApiOnline] = useState<boolean | null>(null);
  const [hydrated, setHydrated] = useState(false);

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
    if (!hydrated || apiOnline === false) return;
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

  // Wheel zoom centered on the cursor (native listener so preventDefault works).
  useEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      const target = event.target as HTMLElement;
      if (target.closest('textarea,input,button')) return;
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      setViewport((current) => {
        const zoom = Math.max(
          0.25,
          Math.min(2.5, current.zoom * Math.exp(-event.deltaY * 0.0015))
        );
        const ratio = zoom / current.zoom;
        return {
          zoom,
          x: px - (px - current.x) * ratio,
          y: py - (py - current.y) * ratio,
        };
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const startPan = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement;
    if (target.closest('[data-source-node],button,input,textarea')) return;
    event.preventDefault();
    const startX = event.clientX;
    const startY = event.clientY;
    const startView = viewportRef.current;

    const onMove = (ev: PointerEvent) => {
      setViewport((current) => ({
        ...current,
        x: Math.round(startView.x + ev.clientX - startX),
        y: Math.round(startView.y + ev.clientY - startY),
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
  }, []);

  const updateNode = useCallback((nodeId: string, patch: Partial<FieldNode>) => {
    const safePatch =
      typeof patch.text === 'string'
        ? { ...patch, text: hideHiddenBrand(patch.text) }
        : typeof patch.prompt === 'string'
          ? { ...patch, prompt: hideHiddenBrand(patch.prompt) }
          : patch;
    setGraph((current) => ({
      ...current,
      nodes: current.nodes.map((node) =>
        node.id === nodeId ? { ...node, ...safePatch } : node
      ),
    }));
  }, []);

  const deleteNode = useCallback((nodeId: string) => {
    setGraph((current) => ({
      ...current,
      nodes: current.nodes.filter((node) => node.id !== nodeId),
      edges: current.edges.filter(
        (edge) => edge.key[0] !== nodeId && edge.key[1] !== nodeId
      ),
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
        const zoom = viewportRef.current.zoom;
        const x = Math.round(startX + (ev.clientX - startClientX) / zoom);
        const y = Math.round(startY + (ev.clientY - startClientY) / zoom);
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
    if (!agent.prompt?.trim() || apiOnline === false) return;
    setRunning(agent.id);
    try {
      const input = {
        agentId: agent.id,
        model: agent.model?.trim() || 'sensenova/sensenova-6.8-flash-lite',
        prompt: agent.prompt.trim(),
      };

      const synced = await fetch('/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ graph: graphRef.current }),
      });
      if (!synced.ok) throw new Error('sync failed');
      const response = await fetch('/fn/deckflow/agent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input }),
      });
      const data = (await response.json()) as {
        ok?: boolean;
        error?: string;
        result?: AgentRunResult;
        graph?: FieldGraph;
      };
      if (data.ok && data.graph && data.result) {
        graphRef.current = data.graph;
        setGraph(data.graph);
      }
    } catch (error) {
      console.error(error);
    } finally {
      setRunning(null);
    }
  }, [apiOnline]);

  const hoveredEdges = useMemo(
    () =>
      hovered
        ? graph.edges.filter(
            (edge) => edge.key[0] === hovered || edge.key[1] === hovered
          )
        : ([] as FieldEdge[]),
    [graph.edges, hovered]
  );

  const relatedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const edge of hoveredEdges) {
      ids.add(edge.key[0]);
      ids.add(edge.key[1]);
    }
    return ids;
  }, [hoveredEdges]);

  return (
    <main
      ref={mainRef}
      onPointerDown={startPan}
      className="relative h-screen w-screen cursor-grab overflow-hidden bg-[#0b0d12] text-[#e6edf7] active:cursor-grabbing"
    >
      <div
        className="pointer-events-none absolute inset-0 opacity-20"
        style={{
          backgroundImage: 'radial-gradient(#334155 1px, transparent 1px)',
          backgroundSize: '24px 24px',
        }}
      />

      <header className="absolute right-0 top-0 z-30 flex items-center gap-2 p-4">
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
      </header>

      <div
        className="absolute left-0 top-0 origin-top-left"
        style={{
          transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`,
        }}
      >
      <svg className="pointer-events-none absolute left-0 top-0 overflow-visible" width="1" height="1">
        {hoveredEdges.map((edge) => {
          const from = graph.nodes.find((node) => node.id === edge.key[0]);
          const to = graph.nodes.find((node) => node.id === edge.key[1]);
          if (!from || !to) return null;
          const path = edgePath(from, to);
          return (
            <g
              key={edge.key.join('\u0000')}
              data-latent-edge={edge.key.join('-')}
            >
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
                {edge.db} dB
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
              <AutoHeightTextarea
                ariaLabel="文本"
                value={hideHiddenBrand(node.text ?? '')}
                onChange={(event) => updateNode(node.id, { text: event.target.value })}
                placeholder="路径 + 标题…"
                className="block w-full resize-none bg-transparent px-3 py-2.5 text-[13px] leading-5 text-white/85 outline-none placeholder:text-white/25"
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
                aria-label="模型"
                value={node.model ?? ''}
                onChange={(event) => updateNode(node.id, { model: event.target.value })}
                placeholder="provider/model"
                className="w-full rounded-md border border-white/10 bg-black/20 px-2.5 py-1.5 text-xs text-white/85 outline-none placeholder:text-white/25 focus:border-violet-400/60"
              />
              <AutoHeightTextarea
                ariaLabel="Prompt"
                value={hideHiddenBrand(node.prompt ?? '')}
                onChange={(event) => updateNode(node.id, { prompt: event.target.value })}
                placeholder="Prompt"
                className="w-full resize-none rounded-md border border-white/10 bg-black/20 px-2.5 py-2 text-xs leading-5 text-white/85 outline-none placeholder:text-white/25 focus:border-violet-400/60"
              />
              <div className="flex justify-end">
                <button
                  type="button"
                  disabled={running !== null || !node.prompt?.trim() || apiOnline === false}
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
              {node.result ? (
                <AgentResult agentId={node.id} text={node.result} />
              ) : null}
            </div>
          </div>
        );
      })}
      </div>
    </main>
  );
}