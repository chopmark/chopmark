// Checks tools/glama/start.sh from outside, as an MCP directory would: starts it, speaks MCP
// over its standard input and output, and expects Chopmark's five tools.
//
//   node tools/glama/check.mjs

import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const EXPECTED = ['describe', 'propose', 'propose_undo', 'read', 'status'];
const start = join(dirname(fileURLToPath(import.meta.url)), 'start.sh');
const child = spawn('bash', [start], { stdio: ['pipe', 'pipe', 'inherit'] });
const fail = (message) => {
  console.error(`tools/glama/check.mjs: ${message}`);
  child.kill();
  process.exit(1);
};
const timer = setTimeout(() => fail('no answer to tools/list within 120 seconds.'), 120_000);
child.on('exit', (code) => fail(`the start script ended with status ${code} before it answered.`));

const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'glama-check', version: '1' } } });

createInterface({ input: child.stdout }).on('line', (line) => {
  let answer;
  try {
    answer = JSON.parse(line);
  } catch {
    fail(`standard output held a line that is not JSON: ${line.slice(0, 200)}`);
  }
  if (answer.error) fail(`request ${answer.id} was answered with an error: ${JSON.stringify(answer.error)}`);
  if (answer.id === 1) {
    send({ method: 'notifications/initialized' });
    send({ id: 2, method: 'tools/list' });
  }
  if (answer.id === 2) {
    const names = (answer.result?.tools ?? []).map((tool) => tool.name).sort();
    if (JSON.stringify(names) !== JSON.stringify(EXPECTED)) fail(`expected the tools ${EXPECTED.join(', ')}, and got ${names.join(', ')}.`);
    clearTimeout(timer);
    child.removeAllListeners('exit');
    child.stdin.end();
    console.log(`The start script answers with Chopmark's five tools: ${names.join(', ')}.`);
    process.exit(0);
  }
});
