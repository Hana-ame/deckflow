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
}

const port = Number(process.env.PORT || 3000);
app.listen(port, '0.0.0.0', () => {
  console.log(`DeckFlow listening on http://127.0.0.1:${port}`);
});