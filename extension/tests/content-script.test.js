/**
 * Step 4 Unit Test Suite — content/content-script.js
 */
import { createMockWindow, createMockRuntime } from './helpers/mock-dom-chrome.js';
import '../content/chatgpt-adapter.js';
import '../content/content-script.js';

const adapterApi = globalThis.SuperAIManagerAdapter;
const contentApi = globalThis.SuperAIManagerContentScript;

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}
function assertEq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${msg}\n  Expected: ${JSON.stringify(expected)}\n  Actual:   ${JSON.stringify(actual)}`);
  }
}

export async function runContentScriptTests() {
  const results = [];
  async function test(name, fn) {
    const t0 = Date.now();
    try {
      await fn();
      results.push({ name, status: 'PASS', durationMs: Date.now() - t0 });
    } catch (err) {
      results.push({ name, status: 'FAIL', durationMs: Date.now() - t0, error: err.message });
    }
  }

  await test('Initializes on ChatGPT origin, prevents duplicate listeners, and sends initial context', async () => {
    const env = createMockWindow('https://chatgpt.com/c/conv_init_1111');
    const rt = createMockRuntime('ext_id_saim');
    const ctrl = contentApi.createContentScriptController({
      adapterApi,
      runtime: rt.runtime,
      window: env.win,
    });

    assert(ctrl.init() === true, 'First init succeeds');
    assert(ctrl.init() === false, 'Second init blocked (duplicate guard)');
    assertEq(rt.onMessage.count(), 1, 'Exactly one runtime message listener attached');
    assertEq(rt.sentMessages.length, 1, 'Initial PAGE_NAVIGATED emitted');
    assertEq(rt.sentMessages[0].protocol, 'saim.v1', 'Envelope protocol matches saim.v1');
    assertEq(rt.sentMessages[0].type, 'PAGE_NAVIGATED', 'Initial message type');

    ctrl.destroy();
    assertEq(rt.onMessage.count(), 0, 'Message listener removed on destroy');
    assertEq(env.win.listenerCount('pagehide'), 0, 'pagehide listener removed on destroy');
    assert(ctrl.isDestroyed(), 'Controller marked destroyed');
  });

  await test('Rejects initialization completely on unsupported hosts', async () => {
    const env = createMockWindow('https://not-chatgpt.example/c/1234');
    const rt = createMockRuntime('ext_id_saim');
    const ctrl = contentApi.createContentScriptController({
      adapterApi,
      runtime: rt.runtime,
      window: env.win,
    });

    assert(ctrl.init() === false, 'Init refused on unsupported site');
    assertEq(rt.onMessage.count(), 0, 'Zero runtime listeners attached');
    assertEq(rt.sentMessages.length, 0, 'Zero messages emitted');
  });

  await test('Rejects invalid messages, wrong protocol, and unauthorized senders', async () => {
    const env = createMockWindow('https://chatgpt.com/c/conv_sec_2222');
    const rt = createMockRuntime('ext_id_saim');
    const ctrl = contentApi.createContentScriptController({
      adapterApi,
      runtime: rt.runtime,
      window: env.win,
    });
    ctrl.init();

    const rNull = ctrl.handleMessage(null, { id: 'ext_id_saim' });
    assert(!rNull.ok && rNull.error.code === 'INVALID_MESSAGE', 'Null rejected');

    const rProto = ctrl.handleMessage(
      { protocol: 'bad.v0', requestId: '1', type: 'PAGE_PING', payload: {} },
      { id: 'ext_id_saim' }
    );
    assert(!rProto.ok && rProto.error.code === 'INVALID_PROTOCOL', 'Wrong protocol rejected');

    const rSender = ctrl.handleMessage(
      contentApi.createEnvelope('PAGE_PING', {}),
      { id: 'evil_extension_id' }
    );
    assert(!rSender.ok && rSender.error.code === 'UNAUTHORIZED_SENDER', 'Wrong sender rejected');

    const rAction = ctrl.handleMessage(
      contentApi.createEnvelope('DB_BACKUP_EXPORT', {}),
      { id: 'ext_id_saim' }
    );
    assert(!rAction.ok && rAction.error.code === 'UNSUPPORTED_ACTION', 'Privileged action blocked in content script');

    const rOk = ctrl.handleMessage(
      contentApi.createEnvelope('PAGE_PING', {}),
      { id: 'ext_id_saim' }
    );
    assert(rOk.ok && rOk.data.conversationId === 'conv_sec_2222', 'Valid PAGE_PING succeeds');

    ctrl.destroy();
  });

  await test('Emits PAGE_NAVIGATED on SPA route changes and handles disconnected background gracefully', async () => {
    const env = createMockWindow('https://chat.openai.com/c/conv_a');
    const rt = createMockRuntime('ext_id_saim', () => Promise.reject(new Error('Extension context invalidated')));
    const ctrl = contentApi.createContentScriptController({
      adapterApi,
      runtime: rt.runtime,
      window: env.win,
    });

    ctrl.init();
    env.win.history.pushState({}, '', '/c/conv_b');

    assertEq(rt.sentMessages.length, 2, 'Initial + pushState navigation emitted');
    assertEq(rt.sentMessages[1].payload.previousConversationId, 'conv_a', 'Previous ID tracked');
    assertEq(rt.sentMessages[1].payload.metadata.conversationId, 'conv_b', 'New ID tracked');

    const sendErr = await ctrl.sendToBackground('PAGE_NAVIGATED', {});
    assert(!sendErr.ok && sendErr.error.code === 'CONTEXT_INVALIDATED', 'Context error caught cleanly');

    ctrl.destroy();
  });

  await test('Enforces explicit user action for COMPOSER_INSERT_PROMPT', async () => {
    const env = createMockWindow('https://chatgpt.com/c/conv_ins_3333');
    const composer = { tagName: 'DIV', isContentEditable: true, textContent: '', getAttribute: () => 'true' };
    env.setQuerySelector('#prompt-textarea', composer);
    const rt = createMockRuntime('ext_id_saim');
    const ctrl = contentApi.createContentScriptController({
      adapterApi,
      runtime: rt.runtime,
      window: env.win,
    });
    ctrl.init();

    const denied = ctrl.handleMessage(
      contentApi.createEnvelope('COMPOSER_INSERT_PROMPT', { renderedText: 'Hi', userInitiated: false }),
      { id: 'ext_id_saim' }
    );
    assert(!denied.ok && denied.error.code === 'EXPLICIT_ACTION_REQUIRED', 'Auto-insert blocked');
    assertEq(composer.textContent, '', 'Composer stays empty');

    const allowed = ctrl.handleMessage(
      contentApi.createEnvelope('COMPOSER_INSERT_PROMPT', { renderedText: 'Draft prompt', userInitiated: true }),
      { id: 'ext_id_saim' }
    );
    assert(allowed.ok && composer.textContent === 'Draft prompt', 'Explicit insert succeeds');

    ctrl.destroy();
  });

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  return { total: results.length, passed, failed, results };
}

const isCli =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  process.argv[1].endsWith('content-script.test.js');

if (isCli) {
  const summary = await runContentScriptTests();
  for (const r of summary.results) {
    console.log(`[${r.status}] ${r.name} (${r.durationMs}ms)${r.error ? `\n       ${r.error}` : ''}`);
  }
  console.log(`\nSummary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed.`);
  if (summary.failed > 0) process.exit(1);
}
