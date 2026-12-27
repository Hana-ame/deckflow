import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDeckFlowApp } from './server/deckflowServer';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = createDeckFlowApp();
const distDir = path.join(__dirname, 'dist');

if (fs.existsSync(distDir)) {
  app.use(express.static(distDir));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(distDir, 'index.html'));
  });
} else {
  console.warn(`[canvas] dist directory not found at ${distDir}; API only until a CI dist artifact is installed.`);
}

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
app.listen(port, host, () => {
  console.log(`Canvas listening on http://${host}:${port}`);
});