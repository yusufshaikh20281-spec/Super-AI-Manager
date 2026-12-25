import { runDatabaseTests } from './database.test.js';

const summaryEl = document.getElementById('summary');
const resultsEl = document.getElementById('results');
const runBtn = document.getElementById('run');

async function execute() {
  runBtn.disabled = true;
  summaryEl.textContent = 'Running tests against native window.indexedDB...';
  resultsEl.replaceChildren();

  const report = await runDatabaseTests(window.indexedDB);
  summaryEl.textContent = `Summary: ${report.passed}/${report.total} passed, ${report.failed} failed.`;

  for (const r of report.results) {
    const li = document.createElement('li');
    li.className = r.status === 'PASS' ? 'pass' : 'fail';
    const title = document.createElement('div');
    title.textContent = `[${r.status}] ${r.name} (${r.durationMs}ms)`;
    li.appendChild(title);
    if (r.error) {
      const pre = document.createElement('pre');
      pre.textContent = r.error;
      li.appendChild(pre);
    }
    resultsEl.appendChild(li);
  }

  runBtn.disabled = false;
}

runBtn.addEventListener('click', execute);
