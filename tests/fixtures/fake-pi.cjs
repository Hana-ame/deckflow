#!/usr/bin/env node
/**
 * Deterministic pi CLI stub for tests and CI.
 * Reads the same flags the real DeckFlow agent passes to pi and prints one answer.
 */
const args = process.argv.slice(2);
function valueOf(flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] || '' : '';
}
const provider = valueOf('--provider');
const model = valueOf('--model');
const marker = args.lastIndexOf('--');
const prompt = marker >= 0 ? args[marker + 1] || '' : args[args.length - 1] || '';
const context = valueOf('--append-system-prompt');
const factCount = (context.match(/^\d+\. /gm) || []).length;
process.stdout.write(
  `fake-pi model=${provider ? `${provider}/` : ''}${model} facts=${factCount} prompt=${prompt}\n`
);