import {
  Activity,
  Bot,
  Check,
  Copy,
  FileText,
  Loader2,
  Play,
  Plus,
  Radio,
  RotateCcw,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  WheelEvent as ReactWheelEvent,
} from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addManualNode,
  cloneGraph,
  createInitialGraph,
  dbmInfo,
  graphStats,
  isFieldGraph,
} from './engine/sourceField';
import { runAgentLocally } from './engine/localRunner';
import type {
  FieldEdge,
  FieldGraph,
  FieldNode,
  RecalledFact,
} from './engine/sourceField';

const STORAGE_KEY = 'sourcefield.graph.v2';
const TEXT_WIDTH = 348;
const AGENT_WIDTH = 392;
const TEXT_PORT_Y = 118;
const AGENT_PORT_Y = 124;

interface ToolCallLog {
  tool: string;
  arguments: Record<string, unknown>;
  returned: number;
  limit: number;
  addedEdges: number;
  updatedEdges: number;
  isolatedNodeIds: string[];
}

interface AgentRunResult {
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
  toolCalls: ToolCallLog[];
  resultFactId?: string;
}

interface ToastState {
  id: number;
  kind: 'info' | 'error';
  text: string;
}

function loadInitialGraph(): FieldGraph {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (isFieldGraph(parsed) && parsed.nodes.length > 0) {
        return cloneGraph(parsed);
      }
    }
  } catch {
    // Ignore broken localStorage and start fresh.
  }
  return createInitialGraph();
}

function dbmColor(dbm: number): string {
  if (dbm === 0) return '#38bdf8';
  if (dbm >= -10) return '#a78bfa';
  if (dbm >= -20) return '#fbbf24';
  return '#f472b6';
}

function originLabel(origin?: FieldNode['origin']): string | null {
  if (origin === 'relay') return '自动隔离中继';
  if (origin === 'mirror') return '自动复制事实源';
  if (origin === 'result') return 'agent 结果';
  return null;
}

function truncateText(text: string, maxLength: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, maxLength - 1)}…`;
}

function edgePath(source: FieldNode, target: FieldNode): {
  d: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  labelX: number;
  labelY: number;
} {
  const x1 = source.x + TEXT_WIDTH;
  const y1 = source.y + TEXT_PORT_Y;
  const x2 = target.x;
  const y2 = target.y + AGENT_PORT_Y;
  const bend = Math.max(70, Math.abs(x2 - x1) * 0.42);
  return {
    d: `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`,
    x1,
    y1,
    x2,
    y2,
    labelX: (x1 + x2) / 2,
    labelY: (y1 + y2) / 2 - 10,
  };
}

export default function App() {
  const initialGraph = useMemo(() => loadInitialGraph(), []);
  const [graph, setGraph] = useState<FieldGraph>(initialGraph);
  const graphRef = useRef(graph);
  graphRef.current = graph;

  const [viewport, setViewport] = useState({ x: 0, y: 0, zoom: 1 });
  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 });
  const canvasRef = useRef<HTMLDivElement>(null);
  const hasFittedRef = useRef(false);

  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(
    initialGraph.nodes.find((node) => node.type === 'agent')?.id ?? null
  );
  const [apiOnline, setApiOnline] = useState<boolean | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [runningAgentId, setRunningAgentId] = useState<string | null>(null);
  const [agentResults, setAgentResults] = useState<Record<string, AgentRunResult>>({});
  const [lastRun, setLastRun] = useState<AgentRunResult | null>(null);
  const [mcpOpen, setMcpOpen] = useState(false);
  const [mcpTools, setMcpTools] = useState<Array<{ name: string; description: string }>>([]);
  const [copied, setCopied] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);

  const stats = useMemo(() => graphStats(graph), [graph]);

  const showToast = useCallback(
    (text: string, kind: ToastState['kind'] = 'info') => {
      setToast({ id: Date.now(), kind, text });
    },
    []
  );

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => {
      setToast((current) => (current?.id === toast.id ? null : current));
    }, 3600);
    return () => window.clearTimeout(timer);
  }, [toast]);

  // Unified DB hydration: with a backend, the server SQLite DB is the source of
// truth shared by canvas and tools; static hosting falls back to localStorage.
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

  // Persist locally and sync canvas edits into the shared server DB.
  useEffect(() => {
    if (!hydrated) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(graph));
    } catch {
      // Ignore storage quota errors.
    }
    // Already detected static hosting: no point posting to a missing API.
    if (apiOnline === false) return;
    const timer = window.setTimeout(() => {
      fetch('/api/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ graph }),
      })
        .then(async (response) => {
          const data = await response.json();
          setApiOnline(Boolean(response.ok && data?.ok));
        })
        .catch(() => {
          // Static hosting (e.g. GitHub Pages): runs fall back to the local runner.
          setApiOnline(false);
        });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [graph, hydrated, apiOnline]);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const update = () => {
      const rect = el.getBoundingClientRect();
      setCanvasSize({ width: rect.width, height: rect.height });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const centerGraph = useCallback((target: FieldGraph) => {
    const el = canvasRef.current;
    if (!el || target.nodes.length === 0) return;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const node of target.nodes) {
      const width = node.type === 'text' ? TEXT_WIDTH : AGENT_WIDTH;
      const height = node.type === 'text' ? 330 : 390;
      minX = Math.min(minX, node.x);
      minY = Math.min(minY, node.y);
      maxX = Math.max(maxX, node.x + width);
      maxY = Math.max(maxY, node.y + height);
    }
    const contentW = Math.max(300, maxX - minX);
    const contentH = Math.max(260, maxY - minY);
    const topSafe = 74;
    const availW = Math.max(320, rect.width - 80);
    const availH = Math.max(280, rect.height - topSafe - 70);
    const zoom = Math.max(
      0.55,
      Math.min(1, Math.min(availW / contentW, availH / contentH))
    );
    const x = 40 + (availW - contentW * zoom) / 2 - minX * zoom;
    const y = topSafe + (availH - contentH * zoom) / 2 - minY * zoom;
    setViewport({
      x: Math.round(x),
      y: Math.round(y),
      zoom: Number(zoom.toFixed(3)),
    });
  }, []);

  useEffect(() => {
    if (
      !hydrated ||
      hasFittedRef.current ||
      canvasSize.width === 0 ||
      canvasSize.height === 0 ||
      graphRef.current.nodes.length === 0
    ) {
      return;
    }
    hasFittedRef.current = true;
    centerGraph(graphRef.current);
  }, [hydrated, canvasSize.width, canvasSize.height, centerGraph]);

  useEffect(() => {
    if (!mcpOpen) return;
    const fallbackTools = [
      { name: 'recall_facts', description: '按 dBm 为 agent 召回事实并更新 src-dst 连线' },
      { name: 'set_dbm', description: '按 src-dst key 修改任意连线的 dBm' },
      { name: 'upsert_fact', description: '新增基础事实文本框' },
      { name: 'list_connections', description: '列出 text → agent 连线' },
      { name: 'get_graph', description: '返回完整图数据' },
    ];
    if (apiOnline === false) {
      setMcpTools(fallbackTools);
      return;
    }
    fetch('/api/mcp/tools')
      .then((res) => res.json())
      .then((data) => {
        if (data?.ok && Array.isArray(data.tools)) setMcpTools(data.tools);
        else setMcpTools(fallbackTools);
      })
      .catch(() => {
        setMcpTools(fallbackTools);
      });
  }, [mcpOpen, apiOnline]);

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
        (edge) => edge.from !== nodeId && edge.to !== nodeId
      ),
    }));
    setHoveredNodeId((current) => (current === nodeId ? null : current));
    setSelectedNodeId((current) => (current === nodeId ? null : current));
    setAgentResults((current) => {
      const next = { ...current };
      delete next[nodeId];
      return next;
    });
  }, []);

  const handleAddNode = useCallback(
    (type: 'text' | 'agent') => {
      const { graph: next, node } = addManualNode(graphRef.current, type);
      graphRef.current = next;
      setGraph(next);
      setSelectedNodeId(node.id);
      showToast(type === 'text' ? '已新增一个基础事实文本框' : '已新增一个代理点');
    },
    [showToast]
  );

  const handleReset = useCallback(() => {
    const fresh = createInitialGraph();
    graphRef.current = fresh;
    setGraph(fresh);
    setAgentResults({});
    setLastRun(null);
    setHoveredNodeId(null);
    setSelectedNodeId(fresh.nodes.find((node) => node.type === 'agent')?.id ?? null);
    window.requestAnimationFrame(() => centerGraph(fresh));
    showToast('已重置为初始画布：1 个文本框 + 1 个 agent 框');
  }, [centerGraph, showToast]);

  const beginDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, node: FieldNode) => {
      if (event.button !== 0) return;
      event.stopPropagation();
      event.preventDefault();
      setSelectedNodeId(node.id);
      const startClientX = event.clientX;
      const startClientY = event.clientY;
      const startX = node.x;
      const startY = node.y;
      const zoom = viewport.zoom;

      const onMove = (ev: PointerEvent) => {
        const dx = (ev.clientX - startClientX) / zoom;
        const dy = (ev.clientY - startClientY) / zoom;
        setGraph((current) => ({
          ...current,
          nodes: current.nodes.map((item) =>
            item.id === node.id
              ? {
                  ...item,
                  x: Math.round(startX + dx),
                  y: Math.round(startY + dy),
                }
              : item
          ),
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
    [viewport.zoom]
  );

  const runAgent = useCallback(
    async (agent: FieldNode) => {
      if (!agent.prompt?.trim()) {
        showToast('请先填写 prompt，再运行这一轮', 'error');
        return;
      }
      setRunningAgentId(agent.id);
      try {
        // dBm 不在 UI/agent input 中指定：由 tools 调用自己携带。
        const input = {
          agentId: agent.id,
          model: agent.model?.trim() || 'pi-runner/local',
          prompt: agent.prompt.trim(),
        };

        let data: { ok?: boolean; result?: AgentRunResult; graph?: FieldGraph; error?: string } | null =
          null;
        let apiResponded = false;
        if (apiOnline !== false) {
          try {
            // Canvas 编辑先写入统一 DB，随后 tools 在同一 DB 上读写。
            const syncResponse = await fetch('/api/sync', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ graph: graphRef.current }),
            });
            if (!syncResponse.ok) throw new Error('canvas DB sync failed');
            const response = await fetch('/fn/sourcefield/agent', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ input }),
            });
            const contentType = response.headers.get('content-type') || '';
            if (contentType.includes('application/json')) {
              data = await response.json();
              apiResponded = true;
            }
          } catch {
            // Network unavailable on static hosting: fall through to local runner.
          }
        }

        let nextGraph: FieldGraph;
        let result: AgentRunResult;

        if (apiResponded) {
          if (!data?.ok) {
            throw new Error(data?.error || '后端函数调用失败');
          }
          nextGraph = data.graph as FieldGraph;
          result = data.result as AgentRunResult;
          setApiOnline(true);
        } else {
          // GitHub Pages and other static hosts: same single-round semantics locally.
          const local = runAgentLocally(graphRef.current, input);
          nextGraph = local.graph;
          result = local.result;
          setApiOnline(false);
        }

        graphRef.current = nextGraph;
        setGraph(nextGraph);
        setAgentResults((current) => ({ ...current, [agent.id]: result }));
        setLastRun(result);
        const isolated = result.isolatedNodeIds?.length ?? 0;
        showToast(
          `${apiResponded ? '单轮运行完成' : '静态页本地回退'} · tool dBm=${result.dbm} · 召回 ${
            result.facts?.length ?? 0
          } 条` +
            (result.resultFactId ? ' · 结果已写入新事实框' : '') +
            (isolated > 0 ? ` · 自动插入 ${isolated} 个隔离框` : '')
        );
      } catch (error) {
        showToast(`运行失败：${String(error)}`, 'error');
      } finally {
        setRunningAgentId(null);
      }
    },
    [apiOnline, showToast]
  );

  const hoveredEdges = useMemo(() => {
    if (!hoveredNodeId) return [] as FieldEdge[];
    return graph.edges.filter(
      (edge) => edge.from === hoveredNodeId || edge.to === hoveredNodeId
    );
  }, [graph.edges, hoveredNodeId]);

  const relatedNodeIds = useMemo(() => {
    const ids = new Set<string>();
    for (const edge of hoveredEdges) {
      ids.add(edge.from);
      ids.add(edge.to);
    }
    return ids;
  }, [hoveredEdges]);

  // Background pan
  const panRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    viewX: number;
    viewY: number;
  } | null>(null);

  const onCanvasPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement;
    if (
      target.closest(
        '[data-source-node],button,input,textarea,select,a,[data-overlay-panel]'
      )
    ) {
      return;
    }
    panRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      viewX: viewport.x,
      viewY: viewport.y,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onCanvasPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panRef.current;
    if (!pan) return;
    setViewport((current) => ({
      ...current,
      x: pan.viewX + event.clientX - pan.startX,
      y: pan.viewY + event.clientY - pan.startY,
    }));
  };

  const stopPan = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (panRef.current && event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    panRef.current = null;
  };

  const onCanvasWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest('textarea')) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const pointerX = event.clientX - rect.left;
    const pointerY = event.clientY - rect.top;
    const factor = event.deltaY < 0 ? 1.08 : 0.92;
    setViewport((current) => {
      const zoom = Math.max(0.45, Math.min(1.7, current.zoom * factor));
      const worldX = (pointerX - current.x) / current.zoom;
      const worldY = (pointerY - current.y) / current.zoom;
      return {
        zoom: Number(zoom.toFixed(3)),
        x: Math.round(pointerX - worldX * zoom),
        y: Math.round(pointerY - worldY * zoom),
      };
    });
  };

  const copyText = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(label);
      window.setTimeout(() => setCopied((current) => (current === label ? null : current)), 1600);
    } catch {
      showToast('复制失败，请手动选择文本复制', 'error');
    }
  };

  const nodeById = useMemo(() => {
    const map = new Map<string, FieldNode>();
    for (const node of graph.nodes) map.set(node.id, node);
    return map;
  }, [graph.nodes]);

  return (
    <div className="h-screen w-screen overflow-hidden bg-[#0F1117] text-[#E6E9F0] flex flex-col">
      {/* Top bar */}
      <header className="relative z-40 h-[58px] shrink-0 border-b border-[#232836] bg-[#13161E]/95 backdrop-blur px-4 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="h-8 w-8 rounded-lg border border-sky-400/40 bg-sky-400/10 flex items-center justify-center text-sky-300 shrink-0">
            <Radio size={17} strokeWidth={2.2} />
          </div>
          <div className="leading-none min-w-0">
            <div className="flex items-baseline gap-2">
              <span className="font-display text-[16px] font-bold tracking-tight text-[#F8FAFC] whitespace-nowrap">
                源场
              </span>
              <span className="text-[10px] uppercase tracking-[0.18em] text-[#7C87A0] whitespace-nowrap">
                SourceField
              </span>
            </div>
            <p className="mt-1 text-[10px] text-[#6F7A90] whitespace-nowrap hidden sm:block">
              极简事实画布 · hover 显线 · text → agent
            </p>
          </div>
        </div>

        <div className="hidden lg:flex items-center gap-2 text-[11px] text-[#9AA5BA]">
          <span className="rounded-full border border-[#293042] bg-[#171B25] px-2.5 py-1">
            源点 {stats.texts}
          </span>
          <span className="rounded-full border border-[#293042] bg-[#171B25] px-2.5 py-1">
            代理点 {stats.agents}
          </span>
          <span className="rounded-full border border-[#293042] bg-[#171B25] px-2.5 py-1">
            潜线 {stats.edges}
          </span>
          <span className="rounded-full border border-sky-400/25 bg-sky-400/[0.07] px-2.5 py-1 text-sky-300">
            dBm 由 tool 调用指定
          </span>
          {apiOnline === false && (
            <span
              title="当前是静态页模式：运行会回退到浏览器本地单轮 runner；/mcp 与 /fn 需本地启动服务"
              className="rounded-full border border-amber-400/30 bg-amber-400/10 px-2.5 py-1 text-amber-200"
            >
              静态页本地回退
            </span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => handleAddNode('text')}
            className="rounded-md border border-[#2A3143] bg-[#171B25] hover:border-sky-400/50 hover:text-sky-200 px-2.5 py-1.5 text-[11px] text-[#C6CEDD] flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            <Plus size={13} /> 源点
          </button>
          <button
            type="button"
            onClick={() => handleAddNode('agent')}
            className="rounded-md border border-[#2A3143] bg-[#171B25] hover:border-violet-400/50 hover:text-violet-200 px-2.5 py-1.5 text-[11px] text-[#C6CEDD] flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            <Plus size={13} /> 代理点
          </button>
          <button
            type="button"
            onClick={() => setMcpOpen(true)}
            className="rounded-md border border-[#2A3143] bg-[#171B25] hover:border-sky-400/50 hover:text-sky-200 px-2.5 py-1.5 text-[11px] text-[#C6CEDD] flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            <Terminal size={13} /> <span className="hidden sm:inline">MCP 接口</span>
          </button>
          <button
            type="button"
            onClick={() => centerGraph(graphRef.current)}
            title="适应画布"
            className="rounded-md border border-[#2A3143] bg-[#171B25] hover:border-sky-400/50 hover:text-sky-200 px-2.5 py-1.5 text-[11px] text-[#C6CEDD] transition-colors cursor-pointer"
          >
            适应
          </button>
          <button
            type="button"
            onClick={handleReset}
            title="重置画布"
            className="rounded-md border border-[#2A3143] bg-[#171B25] hover:border-rose-400/50 hover:text-rose-200 px-2.5 py-1.5 text-[11px] text-[#C6CEDD] flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            <RotateCcw size={13} /> <span className="hidden xl:inline">重置</span>
          </button>
        </div>
      </header>

      {/* Canvas */}
      <main className="relative flex-1 min-h-0 overflow-hidden">
        <div
          ref={canvasRef}
          className="absolute inset-0 overflow-hidden cursor-grab active:cursor-grabbing"
          style={{
            backgroundImage:
              'radial-gradient(circle at 1px 1px, rgba(148,163,184,0.16) 1px, transparent 0)',
            backgroundSize: '24px 24px',
          }}
          onPointerDown={onCanvasPointerDown}
          onPointerMove={onCanvasPointerMove}
          onPointerUp={stopPan}
          onPointerCancel={stopPan}
          onWheel={onCanvasWheel}
        >
          <div
            className="absolute left-0 top-0 origin-top-left"
            style={{
              transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})`,
            }}
          >
            {/* Hover-only latent edges */}
            <svg
              width="3200"
              height="2200"
              viewBox="0 0 3200 2200"
              className="pointer-events-none absolute left-0 top-0 overflow-visible"
              aria-hidden="true"
            >
              <defs>
                {[0, -10, -20, -30].map((tick) => (
                  <marker
                    key={tick}
                    id={`arrow-${tick}`}
                    markerWidth="8"
                    markerHeight="8"
                    refX="7"
                    refY="4"
                    orient="auto"
                    markerUnits="strokeWidth"
                  >
                    <path d="M 0 0 L 8 4 L 0 8 z" fill={dbmColor(tick)} />
                  </marker>
                ))}
              </defs>
              {hoveredEdges.map((edge) => {
                const source = nodeById.get(edge.from);
                const target = nodeById.get(edge.to);
                if (!source || !target) return null;
                const geometry = edgePath(source, target);
                const color = dbmColor(edge.dbm);
                const markerTick = edge.dbm <= -30 ? -30 : edge.dbm;
                return (
                  <g key={edge.id} data-latent-edge={edge.id}>
                    <path
                      d={geometry.d}
                      fill="none"
                      stroke={color}
                      strokeWidth="2.4"
                      strokeOpacity="0.22"
                      strokeLinecap="round"
                    />
                    <path
                      d={geometry.d}
                      fill="none"
                      stroke={color}
                      strokeWidth="2.1"
                      strokeDasharray="7 7"
                      strokeLinecap="round"
                      className="wire-flowing"
                      markerEnd={`url(#arrow-${markerTick})`}
                    />
                    <circle cx={geometry.x1} cy={geometry.y1} r="4.5" fill={color} />
                    <circle cx={geometry.x2} cy={geometry.y2} r="4.5" fill={color} />
                    <g transform={`translate(${geometry.labelX}, ${geometry.labelY})`}>
                      <rect
                        x="-42"
                        y="-12"
                        width="84"
                        height="24"
                        rx="12"
                        fill="#121620"
                        stroke={color}
                        strokeOpacity="0.55"
                      />
                      <text
                        textAnchor="middle"
                        dominantBaseline="central"
                        fill={color}
                        fontSize="11"
                        fontFamily="JetBrains Mono, ui-monospace, monospace"
                      >
                        {edge.dbm} dBm
                      </text>
                    </g>
                  </g>
                );
              })}
            </svg>

            {graph.nodes.map((node) => {
              const isHovered = hoveredNodeId === node.id;
              const isRelated =
                hoveredNodeId !== null && relatedNodeIds.has(node.id);
              const isDimmed = hoveredNodeId !== null && !isRelated;
              const isSelected = selectedNodeId === node.id;
              const badge = originLabel(node.origin);

              if (node.type === 'text') {
                return (
                  <div
                    key={node.id}
                    data-source-node={node.id}
                    data-node-type="text"
                    onMouseEnter={() => setHoveredNodeId(node.id)}
                    onMouseLeave={() =>
                      setHoveredNodeId((current) =>
                        current === node.id ? null : current
                      )
                    }
                    onPointerDown={(event) => {
                      event.stopPropagation();
                      setSelectedNodeId(node.id);
                    }}
                    className={`absolute rounded-2xl border bg-[#151923] shadow-[0_18px_50px_rgba(0,0,0,0.34)] transition-[opacity,border-color,box-shadow] duration-150 ${
                      isSelected
                        ? 'border-sky-400/80 shadow-[0_0_0_3px_rgba(56,189,248,0.14),0_18px_50px_rgba(0,0,0,0.4)]'
                        : isHovered
                          ? 'border-sky-400/60'
                          : 'border-[#2A3143]'
                    } ${isDimmed ? 'opacity-35' : 'opacity-100'}`}
                    style={{
                      left: node.x,
                      top: node.y,
                      width: TEXT_WIDTH,
                    }}
                  >
                    <div
                      onPointerDown={(event) => beginDrag(event, node)}
                      className="flex items-center justify-between gap-2 border-b border-[#242B3B] px-4 py-3 cursor-move select-none"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="h-7 w-7 rounded-lg bg-sky-400/10 border border-sky-400/25 text-sky-300 flex items-center justify-center shrink-0">
                          <FileText size={14} />
                        </span>
                        <div className="min-w-0">
                          <div className="text-[12px] font-semibold text-[#E8EDF6]">源点</div>
                          <div className="text-[10px] text-[#7F8AA0]">基础事实 · tools 可读</div>
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5">
                        {badge && (
                          <span className="rounded-full border border-amber-400/30 bg-amber-400/10 px-2 py-0.5 text-[9px] text-amber-200 whitespace-nowrap">
                            {badge}
                          </span>
                        )}
                        <button
                          type="button"
                          title="删除文本框"
                          onClick={(event) => {
                            event.stopPropagation();
                            deleteNode(node.id);
                          }}
                          className="h-6 w-6 rounded-md text-[#7C879B] hover:text-rose-300 hover:bg-rose-400/10 flex items-center justify-center cursor-pointer"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                    <div className="p-3.5">
                      <textarea
                        aria-label="基础事实"
                        value={node.text ?? ''}
                        onChange={(event) =>
                          updateNode(node.id, { text: event.target.value })
                        }
                        rows={5}
                        placeholder="写下一则基础事实…"
                        className="w-full resize-y rounded-xl border border-[#2A3143] bg-[#10141C] px-3 py-2.5 text-[12px] leading-5 text-[#DCE4F1] outline-none placeholder:text-[#596376] focus:border-sky-400/55 focus:ring-2 focus:ring-sky-400/10"
                      />
                      <div className="mt-2.5 flex items-center justify-between text-[10px] text-[#6F7A90]">
                        <span>{node.text?.trim().length ?? 0} 字符</span>
                        <span className="flex items-center gap-1.5">
                          <span className="h-1.5 w-1.5 rounded-full bg-sky-400" />
                          事实出口
                        </span>
                      </div>
                    </div>
                    <span
                      className="pointer-events-none absolute h-2.5 w-2.5 rounded-full border border-sky-300 bg-[#0F1117]"
                      style={{ right: -5, top: TEXT_PORT_Y - 5 }}
                    />
                  </div>
                );
              }

              const result = agentResults[node.id];
              const isRunning = runningAgentId === node.id;
              return (
                <div
                  key={node.id}
                  data-source-node={node.id}
                  data-node-type="agent"
                  onMouseEnter={() => setHoveredNodeId(node.id)}
                  onMouseLeave={() =>
                    setHoveredNodeId((current) =>
                      current === node.id ? null : current
                    )
                  }
                  onPointerDown={(event) => {
                    event.stopPropagation();
                    setSelectedNodeId(node.id);
                  }}
                  className={`absolute rounded-2xl border bg-[#151923] shadow-[0_18px_50px_rgba(0,0,0,0.34)] transition-[opacity,border-color,box-shadow] duration-150 ${
                    isSelected
                      ? 'border-violet-400/80 shadow-[0_0_0_3px_rgba(167,139,250,0.14),0_18px_50px_rgba(0,0,0,0.4)]'
                      : isHovered
                        ? 'border-violet-400/60'
                        : 'border-[#2A3143]'
                  } ${isDimmed ? 'opacity-35' : 'opacity-100'}`}
                  style={{
                    left: node.x,
                    top: node.y,
                    width: AGENT_WIDTH,
                  }}
                >
                  <div
                    onPointerDown={(event) => beginDrag(event, node)}
                    className="flex items-center justify-between gap-2 border-b border-[#242B3B] px-4 py-3 cursor-move select-none"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="h-7 w-7 rounded-lg bg-violet-400/10 border border-violet-400/25 text-violet-300 flex items-center justify-center shrink-0">
                        <Bot size={15} />
                      </span>
                      <div className="min-w-0">
                        <div className="text-[12px] font-semibold text-[#E8EDF6]">代理点</div>
                        <div className="text-[10px] text-[#7F8AA0]">
                          Agent · 单轮 prompt + tools
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {badge && (
                        <span className="rounded-full border border-amber-400/30 bg-amber-400/10 px-2 py-0.5 text-[9px] text-amber-200 whitespace-nowrap">
                          {badge}
                        </span>
                      )}
                      <button
                        type="button"
                        title="删除代理点"
                        onClick={(event) => {
                          event.stopPropagation();
                          deleteNode(node.id);
                        }}
                        className="h-6 w-6 rounded-md text-[#7C879B] hover:text-rose-300 hover:bg-rose-400/10 flex items-center justify-center cursor-pointer"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>

                  <div className="p-3.5 space-y-3">
                    <label className="block">
                      <span className="mb-1.5 block text-[10px] uppercase tracking-[0.14em] text-[#7E899F]">
                        模型
                      </span>
                      <input
                        aria-label="模型"
                        value={node.model ?? ''}
                        onChange={(event) =>
                          updateNode(node.id, { model: event.target.value })
                        }
                        placeholder="pi-runner/local"
                        className="w-full rounded-xl border border-[#2A3143] bg-[#10141C] px-3 py-2 text-[12px] text-[#DCE4F1] outline-none placeholder:text-[#596376] focus:border-violet-400/55 focus:ring-2 focus:ring-violet-400/10"
                      />
                    </label>
                    <label className="block">
                      <span className="mb-1.5 block text-[10px] uppercase tracking-[0.14em] text-[#7E899F]">
                        提示词（仅此一轮）
                      </span>
                      <textarea
                        aria-label="提示词"
                        value={node.prompt ?? ''}
                        onChange={(event) =>
                          updateNode(node.id, { prompt: event.target.value })
                        }
                        rows={3}
                        placeholder="只写本轮 prompt，事实交给 tools 召回…"
                        className="w-full resize-y rounded-xl border border-[#2A3143] bg-[#10141C] px-3 py-2.5 text-[12px] leading-5 text-[#DCE4F1] outline-none placeholder:text-[#596376] focus:border-violet-400/55 focus:ring-2 focus:ring-violet-400/10"
                      />
                    </label>

                    <div className="flex items-center justify-between gap-3 pt-0.5">
                      <div className="text-[10px] leading-4 text-[#6F7A90]">
                        只用 prompt 跑一轮
                        <br />
                        dBm 由 tool 调用参数指定
                      </div>
                      <button
                        type="button"
                        disabled={isRunning || runningAgentId !== null}
                        onClick={(event) => {
                          event.stopPropagation();
                          void runAgent(node);
                        }}
                        className="rounded-lg border border-violet-400/40 bg-violet-400/15 hover:bg-violet-400/25 disabled:opacity-50 disabled:cursor-not-allowed px-3 py-2 text-[11px] font-medium text-violet-100 flex items-center gap-1.5 transition-colors cursor-pointer"
                      >
                        {isRunning ? (
                          <Loader2 size={13} className="animate-spin" />
                        ) : (
                          <Play size={13} fill="currentColor" />
                        )}
                        {isRunning ? '运行中…' : '运行一轮'}
                      </button>
                    </div>

                    {result && (
                      <div className="rounded-xl border border-[#2A3143] bg-[#10141C] p-3">
                        <div className="mb-2 flex items-center justify-between gap-2 text-[10px] text-[#7F8AA0]">
                          <span className="flex items-center gap-1.5 text-emerald-300">
                            <Activity size={11} />
                            最近一轮
                          </span>
                          <span className="font-mono-tabular">
                            {result.dbm} dBm · 召回 {result.facts.length}/{result.recallLimit}
                          </span>
                        </div>
                        <div className="text-[10px] leading-5 text-[#8B96AA]">
                          结果已写入独立事实框
                          {result.resultFactId && (
                            <span className="ml-1 font-mono text-[#A5B4FC]">
                              {result.resultFactId}
                            </span>
                          )}
                          ，可被其他 agent 作为事实召回。
                        </div>
                        <div className="mt-2 flex flex-wrap gap-1.5 text-[9px] text-[#8E99AD]">
                          <span className="rounded-full border border-[#2A3143] px-2 py-0.5">
                            tool: recall_facts ×{result.toolCalls.length}
                          </span>
                          <span className="rounded-full border border-[#2A3143] px-2 py-0.5">
                            度数上限 {result.degreeLimit}
                          </span>
                          {result.isolatedNodeIds.length > 0 && (
                            <span className="rounded-full border border-amber-400/35 bg-amber-400/10 px-2 py-0.5 text-amber-200">
                              自动隔离 {result.isolatedNodeIds.length} 框
                            </span>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                  <span
                    className="pointer-events-none absolute h-2.5 w-2.5 rounded-full border border-violet-300 bg-[#0F1117]"
                    style={{ left: -5, top: AGENT_PORT_Y - 5 }}
                  />
                </div>
              );
            })}
          </div>
        </div>

        {/* Bottom-left legend */}
        <div className="pointer-events-none absolute bottom-4 left-4 z-30 max-w-[420px] rounded-xl border border-[#262D3D] bg-[#131720]/90 backdrop-blur px-3.5 py-2.5 text-[10px] leading-5 text-[#8490A6] shadow-xl">
          <span className="text-[#C7D0E0]">默认隐藏全部潜线</span> · hover 任一框才高亮关联框并显示{' '}
          <span className="text-sky-300">text → agent</span> 连线与 dBm。
          <br />
          dBm 由 agent 在 tool 调用里指定并可修改，连线 key = src-dst：0 dBm 最严（召回{' '}
          {dbmInfo(0).recallLimit} 条 / 度数 {dbmInfo(0).degreeLimit}），-10 dBm 放宽（召回{' '}
          {dbmInfo(-10).recallLimit} 条 / 度数 {dbmInfo(-10).degreeLimit}）。超度自动插入隔离中继。
        </div>

        {/* Hover hint */}
        <div className="pointer-events-none absolute bottom-4 right-4 z-30 rounded-full border border-[#262D3D] bg-[#131720]/90 backdrop-blur px-3 py-1.5 text-[10px] text-[#7F8AA0] shadow-xl">
          拖动空白平移 · 滚轮缩放 · 拖框顶栏移动
        </div>
      </main>

      {/* MCP / pi-runner overlay */}
      {mcpOpen && (
        <div
          data-overlay-panel
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"
          onMouseDown={(event: ReactMouseEvent<HTMLDivElement>) => {
            if (event.target === event.currentTarget) setMcpOpen(false);
          }}
        >
          <div className="w-full max-w-[680px] max-h-[84vh] overflow-auto rounded-2xl border border-[#2C3446] bg-[#131720] shadow-2xl">
            <div className="sticky top-0 z-10 flex items-center justify-between border-b border-[#252C3C] bg-[#131720] px-5 py-4">
              <div>
                <h2 className="text-[14px] font-semibold text-[#F1F5FA]">MCP 与 pi-runner 接口</h2>
                <p className="mt-0.5 text-[10px] text-[#7E899F]">
                  画布与 tools 共用同一 SQLite DB · dBm 由 agent 的 tool 调用修改 · key = src-dst
                </p>
              </div>
              <button
                type="button"
                onClick={() => setMcpOpen(false)}
                className="h-8 w-8 rounded-lg border border-[#2A3143] text-[#96A1B6] hover:text-white hover:border-sky-400/50 flex items-center justify-center cursor-pointer"
              >
                <X size={15} />
              </button>
            </div>

            <div className="space-y-5 p-5 text-[12px] text-[#B7C2D5]">
              {apiOnline === false && (
                <div className="rounded-lg border border-amber-400/30 bg-amber-400/[0.07] px-3 py-2 text-[10px] leading-5 text-amber-100">
                  当前是静态页模式（例如 GitHub Pages）：运行按钮会自动回退到浏览器本地单轮 runner，召回与度数隔离规则保持一致。要使用下面的真实 HTTP 端点，请在本机执行{' '}
                  <span className="font-mono">npm run dev</span> 或{' '}
                  <span className="font-mono">npm start</span>。
                </div>
              )}
              <section>
                <div className="mb-2 flex items-center justify-between gap-3">
                  <h3 className="text-[11px] font-semibold uppercase tracking-[0.12em] text-sky-300">
                    MCP · JSON-RPC 2.0 over HTTP
                  </h3>
                  <button
                    type="button"
                    onClick={() => void copyText('mcp', `${location.origin}/mcp`)}
                    className="rounded-md border border-[#2A3143] px-2 py-1 text-[10px] text-[#AAB5C8] hover:border-sky-400/50 flex items-center gap-1 cursor-pointer"
                  >
                    {copied === 'mcp' ? <Check size={11} /> : <Copy size={11} />}
                    {copied === 'mcp' ? '已复制' : '复制端点'}
                  </button>
                </div>
                <code className="block rounded-lg border border-[#2A3143] bg-[#0E1219] px-3 py-2 font-mono text-[11px] text-[#8FD8FF]">
                  POST {location.origin}/mcp
                </code>
                <div className="mt-2 grid gap-1.5 sm:grid-cols-2">
                  {mcpTools.map((tool) => (
                    <div
                      key={tool.name}
                      className="rounded-lg border border-[#262E3F] bg-[#10141C] px-3 py-2"
                    >
                      <div className="font-mono text-[11px] text-violet-200">{tool.name}</div>
                      <div className="mt-1 line-clamp-2 text-[10px] leading-4 text-[#7F8AA0]">
                        {tool.description}
                      </div>
                    </div>
                  ))}
                </div>
                <p className="mt-2 text-[10px] leading-4 text-[#7F8AA0]">
                  连线 key 就是 <span className="font-mono text-sky-300">src-dst</span>（如{' '}
                  <span className="font-mono">text-seed-agent-seed</span>）；agent 可调用{' '}
                  <span className="font-mono text-violet-200">set_dbm</span>{' '}
                  修改任意连线的 dBm，写回同一 DB。
                </p>
                <details className="mt-2 rounded-lg border border-[#262E3F] bg-[#10141C]">
                  <summary className="cursor-pointer px-3 py-2 text-[10px] text-[#8C98AE]">
                    查看 MCP tools/call 请求示例
                  </summary>
                  <pre className="overflow-auto border-t border-[#262E3F] p-3 font-mono text-[10px] leading-4 text-[#93A0B5]">
{`{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "recall_facts",
    "arguments": {
      "agentId": "${graph.nodes.find((n) => n.type === 'agent')?.id ?? 'agent-seed'}",
      "query": "SourceField 强度规则",
      "dbm": -10
    }
  }
}`}
                  </pre>
                </details>
              </section>

              <section>
                <div className="mb-2 flex items-center justify-between gap-3">
                  <h3 className="text-[11px] font-semibold uppercase tracking-[0.12em] text-violet-300">
                    pi-runner 兼容函数调用
                  </h3>
                  <button
                    type="button"
                    onClick={() =>
                      void copyText('fn', `${location.origin}/fn/sourcefield/agent`)
                    }
                    className="rounded-md border border-[#2A3143] px-2 py-1 text-[10px] text-[#AAB5C8] hover:border-violet-400/50 flex items-center gap-1 cursor-pointer"
                  >
                    {copied === 'fn' ? <Check size={11} /> : <Copy size={11} />}
                    {copied === 'fn' ? '已复制' : '复制端点'}
                  </button>
                </div>
                <code className="block rounded-lg border border-[#2A3143] bg-[#0E1219] px-3 py-2 font-mono text-[11px] text-[#C8B5FF]">
                  POST {location.origin}/fn/sourcefield/agent
                </code>
                <p className="mt-2 text-[10px] leading-5 text-[#7F8AA0]">
                  函数模块遵守{' '}
                  <span className="font-mono text-[#AAB5C8]">
                    module.exports = {'{ main, testCases }'}
                  </span>
                  。<span className="font-mono text-[#AAB5C8]">main(input, ctx)</span> 只跑一轮，不把事实拼进
                  prompt，事实只来自 <span className="font-mono text-[#AAB5C8]">ctx.mcpCall('recall_facts', …)</span>。
                </p>
              </section>

              {lastRun && (
                <section>
                  <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-[0.12em] text-emerald-300">
                    最近一轮记录
                  </h3>
                  <div className="rounded-lg border border-[#262E3F] bg-[#10141C] p-3 text-[10px] leading-5 text-[#8F9BB1]">
                    <div>
                      model：<span className="text-[#C7D0E0]">{lastRun.model}</span> · dbm：
                      <span className="text-[#C7D0E0]">{lastRun.dbm}</span> · 单轮：
                      <span className="text-[#C7D0E0]">{lastRun.singleRound ? '是' : '否'}</span>
                    </div>
                    {lastRun.toolCalls.map((call, index) => (
                      <div key={index} className="mt-1 font-mono text-[10px] text-[#9BA8BF]">
                        → {call.tool} {'{'}agentId, query, dbm{'}'} · 返回 {call.returned}/
                        {call.limit} 条 · 新增边 {call.addedEdges}
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Toast */}
      {toast && (
        <div
          className={`fixed left-1/2 bottom-6 z-[60] -translate-x-1/2 rounded-xl border px-4 py-2.5 text-[12px] shadow-2xl ${
            toast.kind === 'error'
              ? 'border-rose-400/40 bg-rose-950/90 text-rose-100'
              : 'border-sky-400/30 bg-[#111926]/95 text-sky-100'
          }`}
        >
          {toast.text}
        </div>
      )}
    </div>
  );
}