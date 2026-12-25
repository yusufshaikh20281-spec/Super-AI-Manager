/**
 * Super AI Manager – Ultimate Edition (v1.0.0)
 * Master Node.js Test Runner — Executes all 16 automated test suites in order.
 *
 * Usage: node extension/tests/run-all.mjs
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SUITES = [
  'database.test.js',
  'chatgpt-adapter.test.js',
  'content-script.test.js',
  'service-worker.test.js',
  'conversation-parser.test.js',
  'media-manager.test.js',
  'archive-engine.test.js',
  'conversation-manager.test.js',
  'prompt-manager.test.js',
  'export-formats.test.js',
  'export-manager.test.js',
  'sync-engine.test.js',
  'dashboard.test.js',
  'popup-sidepanel.test.js',
  'diagnostics.test.js',
  'integration-security.test.js',
];

function parseCounts(output) {
  const slash = output.match(/Summary:\s*(\d+)\s*\/\s*(\d+)\s*passed,\s*(\d+)\s*failed/i);
  if (slash) return { passed: Number(slash[1]), total: Number(slash[2]), failed: Number(slash[3]) };
  const words = output.match(/Summary:\s*(\d+)\s*passed,\s*(\d+)\s*failed\s*\(total\s*(\d+)\)/i);
  if (words) return { passed: Number(words[1]), failed: Number(words[2]), total: Number(words[3]) };
  return null;
}

let grandPassed = 0;
let grandFailed = 0;
let grandTotal = 0;
let failedSuites = 0;

for (const file of SUITES) {
  const fullPath = path.join(__dirname, file);
  const res = spawnSync(process.execPath, [fullPath], { encoding: 'utf8' });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  const counts = parseCounts(combined);

  if (counts) {
    grandPassed += counts.passed;
    grandFailed += counts.failed;
    grandTotal += counts.total;
  }

  const ok = res.status === 0 && (!counts || counts.failed === 0);
  if (!ok) failedSuites += 1;

  const badge = ok ? 'PASS' : 'FAIL';
  const countLabel = counts ? `${counts.passed}/${counts.total} passed, ${counts.failed} failed` : `exit ${res.status}`;
  console.log(`[${badge}] ${file.padEnd(32)} ${countLabel}`);
  if (!ok) {
    console.error(combined);
  }
}

console.log('\n================================================================');
console.log(`TOTAL: ${grandPassed}/${grandTotal} tests passed, ${grandFailed} failed across ${SUITES.length} suites (${failedSuites} failed suites)`);
console.log('================================================================');

if (failedSuites > 0 || grandFailed > 0) {
  process.exit(1);
}
