import { Bot, FileText, Loader2, Play, Plus, Trash2 } from 'lucide-react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addManualNode,
  cloneGraph,
  createInitialGraph,
  isFieldGraph,
} from './engine/deckflow';
import { runAgentLocally } from './engine/localRunner';
import type { FieldEdge, FieldGraph, FieldNode, RecalledFact } from './engine/deckflow';

const STORAGE_KEY = 'deckflow.graph.v1';
const TEXT_WIDTH = 340;
const AGENT_WIDTH = 380;
const TEXT_PORT_Y = 84;
const AGENT_PORT_Y = 108;

const MCP_TOOLS = [
  {
    name: 'set_dbm',
    args: '{ "key": ["src", "dst"], "dbm": -20 }',
    text: '修改一条 text→agent 连线的 dBm（key = [src, dst]）',
  },
  {
    name: 'recall_facts',
    args: '{ "agentId": "agent-seed", "dbm": -20 }',
    text: 'Agent 框按 dBm 获取 text 卡，并回写相关连线 dBm',
  },
];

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
  const mainRef = useRef<HTMLElement>(null);
  const fittedRef = useRef(false);

  const [viewport, setViewport] = useState({ x: 0, y: 0, zoom: 1 });
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const [hovered, setHovered] = useState<string | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [apiOnline, setApiOnline] = useState<boolean | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const mcpUrl = `${location.origin}/mcp`;

  const copyMcpUrl = useCallback(() => {
    navigator.clipboard?.writeText(mcpUrl).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  }, [mcpUrl]);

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

  const fitView = useCallback((target: FieldGraph) => {
    const el = mainRef.current;
    if (!el || target.nodes.length === 0) return;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const node of target.nodes) {
      const width = node.type === 'text' ? TEXT_WIDTH : AGENT_WIDTH;
      const height = node.type === 'text' ? 165 : 230;
      minX = Math.min(minX, node.x);
      minY = Math.min(minY, node.y);
      maxX = Math.max(maxX, node.x + width);
      maxY = Math.max(maxY, node.y + height);
    }
    const pad = 36;
    const top = 56;
    const availW = Math.max(280, rect.width - pad * 2);
    const availH = Math.max(220, rect.height - top - pad);
    const zoom = Math.max(
      0.35,
      Math.min(1, Math.min(availW / Math.max(1, maxX - minX), availH / Math.max(1, maxY - minY)))
    );
    setViewport({
      x: Math.round(pad + (availW - (maxX - minX) * zoom) / 2 - minX * zoom),
      y: Math.round(top + (availH - (maxY - minY) * zoom) / 2 - minY * zoom),
      zoom: Number(zoom.toFixed(3)),
    });
  }, []);

  useEffect(() => {
    if (!hydrated || fittedRef.current) return;
    fittedRef.current = true;
    fitView(graphRef.current);
  }, [hydrated, fitView]);

  // Wheel zoom centered on the cursor (native listener so preventDefault works).
  useEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      if ((event.target as HTMLElement).closest('[data-mcp-panel]')) return;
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
    if (target.closest('[data-source-node],[data-mcp-panel],button,input,textarea')) return;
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
          const response = await fetch('/fn/deckflow/agent', {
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
      onDoubleClick={(event) => {
        const target = event.target as HTMLElement;
        if (!target.closest('[data-source-node],[data-mcp-panel],button,input,textarea')) {
          fitView(graphRef.current);
        }
      }}
      className="relative h-screen w-screen cursor-grab overflow-hidden bg-[#0b0d12] text-[#e6edf7] active:cursor-grabbing"
    >
      <div
        className="pointer-events-none absolute inset-0 opacity-20"
        style={{
          backgroundImage: 'radial-gradient(#334155 1px, transparent 1px)',
          backgroundSize: '24px 24px',
        }}
      />

      <header className="absolute left-0 right-0 top-0 z-30 flex items-center justify-between px-4 py-3">
        <span className="text-sm font-semibold tracking-wide text-white/85">DeckFlow</span>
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
          <button
            type="button"
            onClick={() => setMcpOpen((open) => !open)}
            className="rounded-md border border-white/10 bg-white/[0.04] px-2.5 py-1.5 text-xs text-white/75 hover:bg-white/10 cursor-pointer"
          >
            MCP
          </button>
        </div>
      </header>

      {mcpOpen && (
        <div
          data-mcp-panel
          className="absolute right-4 top-14 z-40 w-[390px] max-w-[calc(100vw-2rem)] rounded-xl border border-white/10 bg-[#121722] p-3 shadow-2xl"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-white/85">MCP · JSON-RPC 2.0</span>
            <button
              type="button"
              onClick={() => setMcpOpen(false)}
              className="text-white/40 hover:text-white cursor-pointer"
              title="关闭"
            >
              ×
            </button>
          </div>
          <div className="mt-2 flex items-center gap-2 rounded-md border border-white/10 bg-black/20 px-2 py-1.5 font-mono text-[11px] text-sky-300">
            <span className="min-w-0 flex-1 truncate">POST {mcpUrl}</span>
            <button
              type="button"
              onClick={copyMcpUrl}
              className="shrink-0 text-white/55 hover:text-white cursor-pointer"
            >
              {copied ? '已复制' : '复制'}
            </button>
          </div>
          {apiOnline === false && (
            <div className="mt-2 text-[11px] text-amber-300/85">
              静态页没有 MCP 后端；本地 npm run dev 后可用。
            </div>
          )}
          <div className="mt-3 space-y-2">
            {MCP_TOOLS.map((tool) => (
              <div key={tool.name} className="rounded-md border border-white/10 p-2">
                <div className="font-mono text-[11px] text-violet-300">{tool.name}</div>
                <div className="mt-1 text-[11px] leading-4 text-white/55">{tool.text}</div>
                <div className="mt-1.5 overflow-x-auto rounded bg-black/25 px-2 py-1 font-mono text-[10px] text-white/65">
                  {tool.args}
                </div>
              </div>
            ))}
          </div>
          <div className="mt-2.5 text-[10px] leading-4 text-white/35">
            全部工具：recall_facts · set_dbm · upsert_fact · list_connections · get_graph
          </div>
        </div>
      )}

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
      </div>

      {message && (
        <div className="pointer-events-none absolute bottom-4 left-1/2 z-30 -translate-x-1/2 rounded-md border border-white/10 bg-black/70 px-3 py-1.5 text-xs text-white/80 backdrop-blur">
          {message}
        </div>
      )}
    </main>
  );
}