#!/usr/bin/env node
/**
 * Minimal pi-runner mock for CI smoke tests.
 * Implements the three endpoints used by DeckFlow:
 *   POST /pi/admin/sessions/:room/:nodeId/prompt
 *   GET  /pi/admin/sessions/:room/:nodeId/state
 *   POST /pi/admin/sessions/:room/:nodeId/reset
 */
const http = require('node:http');

const port = Number(process.argv[2] || process.env.FAKE_PI_RUNNER_PORT || 4100);
const sessions = new Map();
let seq = 0;

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const match = url.pathname.match(/^\/pi\/admin\/sessions\/([^/]+)\/([^/]+)\/(prompt|state|reset)$/);
  if (!match) {
    send(res, 404, { ok: false, error: 'Not found' });
    return;
  }
  const [, room, nodeId, action] = match;
  const key = `${room}/${nodeId}`;

  if (action === 'prompt' && req.method === 'POST') {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        // ignore malformed JSON in fixture
      }
      seq += 1;
      sessions.set(key, {
        message: String(body.message || ''),
        model: String(body.model || ''),
        provider: String(body.provider || ''),
        backend: String(body.backend || ''),
        toolProfile: String(body.toolProfile || ''),
        statePolls: 0,
        runNumber: seq,
      });
      send(res, 200, { ok: true, status: 'running', response: { success: true, data: { disposition: 'started' } } });
    });
    return;
  }

  if (action === 'state' && req.method === 'GET') {
    const session = sessions.get(key);
    if (!session) {
      send(res, 404, { ok: false, error: 'Session not found' });
      return;
    }
    session.statePolls += 1;
    const done = session.statePolls >= 2;
    send(res, 200, {
      ok: true,
      status: done ? 'idle' : 'running',
      turnCount: done ? 1 : 0,
      outputText: done
        ? `fake pi-runner run=${session.runNumber} model=${session.provider ? `${session.provider}/` : ''}${session.model}`
        : '',
      lastStopReason: '',
      state: { isStreaming: !done },
    });
    return;
  }

  if (action === 'reset' && req.method === 'POST') {
    sessions.delete(key);
    send(res, 200, { ok: true });
    return;
  }

  send(res, 405, { ok: false, error: 'Method not allowed' });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`fake-pi-runner listening on http://127.0.0.1:${port}`);
});