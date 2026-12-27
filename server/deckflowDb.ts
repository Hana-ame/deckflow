import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  cloneGraph,
  createInitialGraph,
  edgeKey,
} from '../src/engine/deckflow.ts';
import type {
  FieldEdge,
  FieldGraph,
  FieldNode,
} from '../src/engine/deckflow.ts';

interface NodeRow {
  id: string;
  type: string;
  x: number;
  y: number;
  text: string | null;
  result: string | null;
  model: string | null;
  prompt: string | null;
  created_at: number;
}

interface EdgeRow {
  from_node: string;
  to_node: string;
  db: number;
}

/**
 * Single DeckFlow SQLite store shared by the canvas API, MCP tools and pi-runner.
 */
export class DeckFlowDb {
  private readonly db: DatabaseSync;

  constructor(dbPath?: string) {
    const resolved =
      dbPath ??
      process.env.DECKFLOW_DB_PATH ??
      path.resolve(process.cwd(), 'data', 'deckflow.db');
    if (resolved !== ':memory:') {
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
    }
    this.db = new DatabaseSync(resolved);
    this.db.exec('PRAGMA foreign_keys = ON');
    if (resolved !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL');
    }
    this.createTables();
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM nodes').get() as {
      count: number;
    };
    if (Number(row.count) === 0) {
      this.writeGraph(createInitialGraph());
    }
  }

  private createTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL CHECK (type IN ('text', 'agent')),
        x REAL NOT NULL,
        y REAL NOT NULL,
        text TEXT,
        result TEXT,
        model TEXT,
        prompt TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS edges (
        from_node TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        to_node TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        db REAL NOT NULL,
        PRIMARY KEY (from_node, to_node)
      );
    `);
    // Keep existing local canvases usable after adding agent.result.
    const columns = this.db.prepare('PRAGMA table_info(nodes)').all() as Array<{
      name: string;
    }>;
    if (!columns.some((column) => column.name === 'result')) {
      this.db.exec('ALTER TABLE nodes ADD COLUMN result TEXT');
    }
  }

  readGraph(): FieldGraph {
    const nodeRows = this.db
      .prepare(
        `SELECT id, type, x, y, text, result, model, prompt, created_at
         FROM nodes ORDER BY rowid ASC`
      )
      .all() as unknown as NodeRow[];
    const edgeRows = this.db
      .prepare(
        `SELECT from_node, to_node, db
         FROM edges ORDER BY rowid ASC`
      )
      .all() as unknown as EdgeRow[];

    const nodes: FieldNode[] = nodeRows.map((row) => ({
      id: row.id,
      type: row.type === 'agent' ? 'agent' : 'text',
      x: Number(row.x),
      y: Number(row.y),
      ...(row.text !== null ? { text: row.text } : {}),
      ...(row.result !== null ? { result: row.result } : {}),
      ...(row.model !== null ? { model: row.model } : {}),
      ...(row.prompt !== null ? { prompt: row.prompt } : {}),
      createdAt: Number(row.created_at),
    }));

    const edges: FieldEdge[] = edgeRows.map((row) => ({
      key: edgeKey(row.from_node, row.to_node),
      db: Number(row.db),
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
          (id, type, x, y, text, result, model, prompt, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const node of graph.nodes) {
        insertNode.run(
          node.id,
          node.type,
          node.x,
          node.y,
          node.text ?? null,
          node.result ?? null,
          node.model ?? null,
          node.prompt ?? null,
          node.createdAt
        );
      }

      const insertEdge = this.db.prepare(
        `INSERT INTO edges (from_node, to_node, db) VALUES (?, ?, ?)`
      );
      for (const edge of graph.edges) {
        insertEdge.run(edge.key[0], edge.key[1], edge.db);
      }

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

export function createDeckFlowDb(dbPath?: string): DeckFlowDb {
  return new DeckFlowDb(dbPath);
}