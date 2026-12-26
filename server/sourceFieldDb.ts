import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  cloneGraph,
  createInitialGraph,
  edgeKey,
} from '../src/engine/sourceField.ts';
import type {
  FieldEdge,
  FieldGraph,
  FieldNode,
  NodeOrigin,
} from '../src/engine/sourceField.ts';

interface NodeRow {
  id: string;
  type: string;
  x: number;
  y: number;
  text: string | null;
  model: string | null;
  prompt: string | null;
  dbm: number;
  origin: string | null;
  created_at: number;
}

interface EdgeRow {
  id: string;
  from_node: string;
  to_node: string;
  dbm: number;
}

function asOrigin(value: string | null): NodeOrigin | undefined {
  if (
    value === 'seed' ||
    value === 'user' ||
    value === 'relay' ||
    value === 'mirror' ||
    value === 'result'
  ) {
    return value;
  }
  return undefined;
}

/**
 * Unified SourceField database.
 * Canvas reads/writes (/api/state, /api/sync) and every MCP / pi-runner tool call
 * use this single SQLite store.
 */
export class SourceFieldDb {
  private readonly db: DatabaseSync;

  constructor(dbPath?: string) {
    const resolved =
      dbPath ??
      process.env.SOURCEFIELD_DB_PATH ??
      path.resolve(process.cwd(), 'data', 'sourcefield.db');
    if (resolved !== ':memory:') {
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
    }
    this.db = new DatabaseSync(resolved);
    this.db.exec('PRAGMA foreign_keys = ON');
    if (resolved !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL');
    }
    this.migrate();
    const seeded = this.db
      .prepare("SELECT value FROM meta WHERE key = 'seeded'")
      .get() as { value?: string } | undefined;
    if (!seeded?.value) {
      this.writeGraph(createInitialGraph());
    }
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL CHECK (type IN ('text', 'agent')),
        x REAL NOT NULL,
        y REAL NOT NULL,
        text TEXT,
        model TEXT,
        prompt TEXT,
        dbm INTEGER NOT NULL DEFAULT -10,
        origin TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS edges (
        id TEXT PRIMARY KEY,
        from_node TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        to_node TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        dbm INTEGER NOT NULL DEFAULT -10,
        UNIQUE (from_node, to_node)
      );
    `);
  }

  readGraph(): FieldGraph {
    const nodeRows = this.db
      .prepare(
        `SELECT id, type, x, y, text, model, prompt, dbm, origin, created_at
         FROM nodes ORDER BY rowid ASC`
      )
      .all() as unknown as NodeRow[];
    const edgeRows = this.db
      .prepare(
        `SELECT id, from_node, to_node, dbm
         FROM edges ORDER BY rowid ASC`
      )
      .all() as unknown as EdgeRow[];

    const nodes: FieldNode[] = nodeRows.map((row) => ({
      id: row.id,
      type: row.type === 'agent' ? 'agent' : 'text',
      x: Number(row.x),
      y: Number(row.y),
      ...(row.text !== null ? { text: row.text } : {}),
      ...(row.model !== null ? { model: row.model } : {}),
      ...(row.prompt !== null ? { prompt: row.prompt } : {}),
      dbm: Number(row.dbm),
      ...(asOrigin(row.origin) ? { origin: asOrigin(row.origin) } : {}),
      createdAt: Number(row.created_at),
    }));

    const edges: FieldEdge[] = edgeRows.map((row) => ({
      // Connection key is always src-dst, even for rows written by older builds.
      id: edgeKey(row.from_node, row.to_node),
      from: row.from_node,
      to: row.to_node,
      dbm: Number(row.dbm),
    }));

    return { version: 1, nodes, edges };
  }

  writeGraph(input: FieldGraph): void {
    const graph = cloneGraph(input);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM edges');
      this.db.exec('DELETE FROM nodes');

      const insertNode = this.db.prepare(
        `INSERT INTO nodes
          (id, type, x, y, text, model, prompt, dbm, origin, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const node of graph.nodes) {
        insertNode.run(
          node.id,
          node.type,
          node.x,
          node.y,
          node.text ?? null,
          node.model ?? null,
          node.prompt ?? null,
          node.dbm ?? -10,
          node.origin ?? null,
          node.createdAt
        );
      }

      const insertEdge = this.db.prepare(
        `INSERT OR REPLACE INTO edges (id, from_node, to_node, dbm)
         VALUES (?, ?, ?, ?)`
      );
      for (const edge of graph.edges) {
        insertEdge.run(edgeKey(edge.from, edge.to), edge.from, edge.to, edge.dbm);
      }

      this.db
        .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('seeded', '1')")
        .run();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}

export function createSourceFieldDb(dbPath?: string): SourceFieldDb {
  return new SourceFieldDb(dbPath);
}