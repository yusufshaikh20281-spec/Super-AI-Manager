/**
 * Zero-dependency browser test runner using native browser IndexedDB.
 * Uses textContent exclusively (strict CSP compatible).
 */
import { runDatabaseTests } from './database.test.js';

const btnRun = document.getElementById('btn-run');
const summaryEl = document.getElementById('summary');
const resultsEl = document.getElementById('results');

async function execute() {
  btnRun.disabled = true;
  summaryEl.textContent = 'Running native browser IndexedDB tests…';
  while (resultsEl.firstChild) resultsEl.removeChild(resultsEl.firstChild);

  try {
    const out = await runDatabaseTests(globalThis.indexedDB);
    const list = Array.isArray(out?.results) ? out.results : [];
    for (const r of list) {
      const li = document.createElement('li');
      li.textContent = `[${r.status}] ${r.name}${r.error ? ` — ${r.error}` : ''}`;
      resultsEl.appendChild(li);
    }
    summaryEl.textContent = `Completed: ${out.passed}/${out.total} passed, ${out.failed} failed.`;
  } catch (err) {
    summaryEl.textContent = `Runner error: ${err?.message || String(err)}`;
  } finally {
    btnRun.disabled = false;
  }
}

btnRun?.addEventListener('click', execute);
