/**
 * Step 4 Unit Test Suite — content/chatgpt-adapter.js
 */
import { createMockWindow } from './helpers/mock-dom-chrome.js';
import '../content/chatgpt-adapter.js';

const adapterApi = globalThis.SuperAIManagerAdapter;

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}
function assertEq(actual, expected, msg) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${msg}\n  Expected: ${JSON.stringify(expected)}\n  Actual:   ${JSON.stringify(actual)}`);
  }
}

export async function runAdapterTests() {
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

  await test('Accepts chatgpt.com and chat.openai.com over HTTPS only', async () => {
    assert(adapterApi.isSupportedUrl('https://chatgpt.com/'), 'chatgpt.com root');
    assert(adapterApi.isSupportedUrl('https://chatgpt.com/c/abc-1234'), 'chatgpt.com chat');
    assert(adapterApi.isSupportedUrl('https://chat.openai.com/c/xyz_9876'), 'chat.openai.com chat');
    assert(!adapterApi.isSupportedUrl('http://chatgpt.com/c/abc-1234'), 'HTTP rejected');
    assert(!adapterApi.isSupportedUrl('https://evilchatgpt.com/c/abc-1234'), 'Lookalike host rejected');
    assert(!adapterApi.isSupportedUrl('https://chatgpt.com.evil.example/c/abc-1234'), 'Subdomain spoof rejected');
    assert(!adapterApi.isSupportedUrl('https://google.com/search?q=chatgpt'), 'Unrelated host rejected');
    assert(!adapterApi.isSupportedUrl('not-a-url'), 'Malformed URL rejected');
  });

  await test('Extracts conversation IDs across standard, GPT, and share routes', async () => {
    const std = adapterApi.parseConversationRoute('https://chatgpt.com/c/67f1a2b3-c4d5-6789?token=ignored');
    assertEq(std.conversationId, '67f1a2b3-c4d5-6789', 'Standard ID extracted');
    assertEq(std.safeUrl, 'https://chatgpt.com/c/67f1a2b3-c4d5-6789', 'Query params stripped from safeUrl');
    assert(!std.isSharedView, 'Standard chat not shared');

    const gpt = adapterApi.parseConversationRoute('https://chatgpt.com/g/g-abc123/c/conv_9999');
    assertEq(gpt.gptId, 'g-abc123', 'GPT ID extracted');
    assertEq(gpt.conversationId, 'conv_9999', 'GPT conversation ID extracted');

    const share = adapterApi.parseConversationRoute('https://chat.openai.com/share/shr_5555');
    assertEq(share.conversationId, 'shr_5555', 'Share ID extracted');
    assert(share.isSharedView, 'Share flag set');

    const home = adapterApi.parseConversationRoute('https://chatgpt.com/');
    assertEq(home.conversationId, null, 'Home page has null conversationId');
    assert(!home.isConversationPage, 'Home page not a conversation');
  });

  await test('Detects message container, turns, composer, and clean title safely', async () => {
    const env = createMockWindow('https://chatgpt.com/c/conv_dom_1234');
    const mockEvents = [];
    const composer = {
      tagName: 'TEXTAREA',
      value: '',
      dispatchEvent(e) {
        mockEvents.push(e.type);
      },
      focus() {
        mockEvents.push('focus');
      },
    };
    const turns = [
      { getAttribute: () => 'user', textContent: 'Hello', querySelector: () => null },
      { getAttribute: () => 'assistant', textContent: 'Hi there!', querySelector: () => ({ nodeName: 'IMG' }) },
    ];
    env.setQuerySelector('main', { nodeName: 'MAIN' });
    env.setQuerySelectorAll('article[data-testid^="conversation-turn-"]', turns);
    env.setQuerySelector('#prompt-textarea', composer);

    const adapter = adapterApi.createChatGPTAdapter({ window: env.win });
    const meta = adapter.getConversationMetadata();
    assertEq(meta.conversationId, 'conv_dom_1234', 'Conversation ID');
    assertEq(meta.title, 'Sample Architecture Chat', 'Cleaned document title');
    assert(meta.hasMessageContainer, 'Container detected');
    assert(meta.hasComposer, 'Composer detected');
    assertEq(meta.messageCount, 2, 'Turn count detected');

    const summaries = adapter.getVisibleTurnSummaries();
    assertEq(summaries[0].role, 'user', 'First turn role');
    assertEq(summaries[1].role, 'assistant', 'Second turn role');
    assertEq(summaries[1].hasAttachments, true, 'Attachment detected');

    // Explicit prompt insertion guard
    const blocked = adapter.insertPromptText('Hello prompt', { userInitiated: false });
    assert(!blocked.ok && blocked.code === 'EXPLICIT_ACTION_REQUIRED', 'Blocked without explicit user action');
    assertEq(composer.value, '', 'Composer untouched when blocked');

    const ok = adapter.insertPromptText('Hello prompt', { userInitiated: true });
    assert(ok.ok && composer.value === 'Hello prompt', 'Inserted with explicit user action');
    assert(mockEvents.includes('input') && mockEvents.includes('focus'), 'Dispatched input and focus');
  });

  await test('Handles SPA navigation, prevents duplicate observers, and restores history on destroy', async () => {
    const env = createMockWindow('https://chatgpt.com/c/conv_first');
    const adapter = adapterApi.createChatGPTAdapter({ window: env.win, debounceMs: 5 });
    const navEvents = [];

    const started1 = adapter.startObservers({
      onNavigate: (meta, prev) => navEvents.push({ from: prev.conversationId, to: meta.conversationId }),
    });
    const started2 = adapter.startObservers({ onNavigate: () => {} });
    assert(started1 === true, 'First startObservers returns true');
    assert(started2 === false, 'Duplicate startObservers prevented');
    assertEq(env.observers.length, 1, 'Only one MutationObserver created');

    env.win.history.pushState({}, '', '/c/conv_second');
    assertEq(navEvents.length, 1, 'pushState triggered navigation event');
    assertEq(navEvents[0], { from: 'conv_first', to: 'conv_second' }, 'Correct navigation IDs');

    env.setUrl('https://chatgpt.com/c/conv_third');
    env.win.dispatchEvent({ type: 'popstate' });
    assertEq(navEvents.length, 2, 'popstate triggered navigation event');
    assertEq(navEvents[1], { from: 'conv_second', to: 'conv_third' }, 'Correct popstate IDs');

    adapter.destroy();
    assert(!adapter.isObserving(), 'Observing flag false after destroy');
    assert(env.observers[0].connected === false, 'MutationObserver disconnected');
    assert(env.win.history.pushState === env.origPushState, 'pushState restored');
    assert(env.win.history.replaceState === env.origReplaceState, 'replaceState restored');
    assertEq(env.win.listenerCount('popstate'), 0, 'popstate listener removed');
    assertEq(env.win.listenerCount('hashchange'), 0, 'hashchange listener removed');
  });

  await test('Refuses to start observers on unsupported websites', async () => {
    const env = createMockWindow('https://example.com/chat');
    const adapter = adapterApi.createChatGPTAdapter({ window: env.win });
    assert(!adapter.isSupportedSite(), 'Unsupported site rejected');
    assert(!adapter.startObservers({}), 'Observers refused on unsupported site');
    assertEq(env.observers.length, 0, 'Zero observers attached');
  });

  const passed = results.filter((r) => r.status === 'PASS').length;
  const failed = results.filter((r) => r.status === 'FAIL').length;
  return { total: results.length, passed, failed, results };
}

const isCli =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  process.argv[1].endsWith('chatgpt-adapter.test.js');

if (isCli) {
  const summary = await runAdapterTests();
  for (const r of summary.results) {
    console.log(`[${r.status}] ${r.name} (${r.durationMs}ms)${r.error ? `\n       ${r.error}` : ''}`);
  }
  console.log(`\nSummary: ${summary.passed}/${summary.total} passed, ${summary.failed} failed.`);
  if (summary.failed > 0) process.exit(1);
}
