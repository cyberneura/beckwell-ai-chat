import { describe, expect, it } from 'vitest';
import type { ChatHost, Item, PermissionItem, QuestionItem, SessionInfo, SlashCommand } from './types.ts';
import { createAiderProtocol } from './aider.ts';

const STATE = { model: 'ollama_chat/qwen', weakModel: 'ollama_chat/qwen', editFormat: 'whole', root: '/repo', files: ['hello.py'], readOnlyFiles: [] };

function setup() {
  const items: Item[] = [];
  const writes: any[] = [];
  const state = {
    busy: true,
    ready: false,
    started: 0,
    writable: true,
    // 設定すると、write はこの Promise が解けるまで返らない (書いている間に届くイベントを再現する)
    gate: null as Promise<void> | null,
    session: null as SessionInfo | null,
    cwd: '',
    commands: [] as SlashCommand[],
  };
  const host: ChatHost = {
    items,
    push: (item) => void items.push(item),
    note: (text, level = 'info') => void items.push({ kind: 'note', text, level }),
    scrollToBottom: () => {},
    write: async (payload) => {
      if (state.gate) await state.gate;
      if (!state.writable) return false;
      writes.push(payload);
      return true;
    },
    setBusy: (busy) => void (state.busy = busy),
    turnStarted: () => void state.started++,
    setReady: (ready) => void (state.ready = ready),
    setSession: (session) => void (state.session = session),
    setUsage: () => {},
    setWorkingDirectory: (cwd) => void (state.cwd = cwd),
    setCommands: (commands) => void (state.commands = commands),
    setModels: () => {},
    clear: () => {},
    restart: () => {},
    interruptFailed: () => {},
  };
  const protocol = createAiderProtocol(host, { resume: null, readClaudeSessions: async () => '' });
  const event = (e: Record<string, unknown>) => protocol.handleMessage(e);
  return { protocol, items, writes, state, event };
}

function ready(ctx = setup()) {
  ctx.protocol.start();
  ctx.event({ type: 'ready', version: '0.86.2', commands: [{ name: 'add', description: 'Add files to the chat' }], ...STATE });
  return ctx;
}

describe('aider protocol', () => {
  it('becomes ready with the model, the files and the commands that the bridge reports', () => {
    // Arrange / Act
    const { state } = ready();

    // Assert
    expect(state.ready).toBe(true);
    expect(state.session).toEqual({ sessionId: '', model: 'ollama_chat/qwen', detail: 'whole · 1 file' });
    expect(state.cwd).toBe('/repo');
    expect(state.commands).toEqual([{ name: 'add', description: 'Add files to the chat', argumentHint: '' }]);
  });

  it('sends a prompt and tells the host that aider received it', async () => {
    // Arrange
    const { protocol, writes, state } = ready();

    // Act
    await protocol.send('/add hello.py');

    // Assert
    expect(writes).toEqual([{ type: 'prompt', text: '/add hello.py' }]);
    expect(state.started).toBe(1);
  });

  it('releases busy when the prompt cannot be written', async () => {
    // Arrange
    const { protocol, state } = ready();
    state.writable = false;

    // Act
    await protocol.send('hello');

    // Assert
    expect(state.busy).toBe(false);
    expect(state.started).toBe(0);
  });

  it('streams thinking and text of each reply into their own items, and settles them at message_end', async () => {
    // Arrange
    const { protocol, items, event } = ready();
    await protocol.send('change it');

    // Act
    event({ type: 'thinking_delta', message: 1, text: '\n\nThe user' });
    event({ type: 'thinking_delta', message: 1, text: ' wants it.\n' });
    event({ type: 'text_delta', message: 1, text: '\n\nhello.py\n' });
    event({ type: 'text_delta', message: 1, text: '```\nprint(1)\n```\n' });
    event({ type: 'message_end', message: 1 });
    event({ type: 'text_delta', message: 2, text: 'Second reply' });

    // Assert
    expect(items).toEqual([
      expect.objectContaining({ kind: 'thinking', text: 'The user wants it.', streaming: false }),
      expect.objectContaining({ kind: 'text', text: 'hello.py\n```\nprint(1)\n```', streaming: false }),
      expect.objectContaining({ kind: 'text', text: 'Second reply', streaming: true }),
    ]);
  });

  it('ends the turn with a result that carries the tokens, the cost and the final text', async () => {
    // Arrange
    const { protocol, items, state, event } = ready();
    await protocol.send('change it');
    event({ type: 'text_delta', message: 1, text: 'Done.' });
    event({ type: 'message_end', message: 1 });

    // Act
    event({ type: 'turn_end', interrupted: false, cost: 0.0123, totalCost: 0.0123, tokensSent: 700, tokensReceived: 100, ...STATE, files: ['a.py', 'b.py'] });

    // Assert
    const result = items.find((i) => i.kind === 'result');
    expect(result).toMatchObject({ kind: 'result', finalText: 'Done.' });
    expect(result?.kind === 'result' && result.summary).toMatch(/^completed · \d+\.\ds · 800 tokens · \$0\.0123$/);
    expect(state.busy).toBe(false);
    expect(state.session?.detail).toBe('whole · 2 files');
  });

  it('closes the streaming items and notes the interruption when the turn was interrupted', async () => {
    // Arrange
    const { protocol, items, writes, state, event } = ready();
    await protocol.send('write an essay');
    event({ type: 'text_delta', message: 1, text: 'Once upon' });

    // Act
    expect(await protocol.interrupt()).toBe(true);
    event({ type: 'message_end', message: 1 });
    event({ type: 'turn_end', interrupted: true, cost: 0, tokensSent: 0, tokensReceived: 0, ...STATE });

    // Assert
    expect(writes.at(-1)).toEqual({ type: 'interrupt' });
    expect(items.find((i) => i.kind === 'result')).toMatchObject({ summary: expect.stringMatching(/^interrupted/), finalText: undefined });
    expect(items.at(-1)).toEqual({ kind: 'note', text: '(interrupted)', level: 'info' });
    expect(state.busy).toBe(false);
  });

  it('joins consecutive output lines of the same level into one note', () => {
    // Arrange
    const { items, event } = ready();

    // Act
    event({ type: 'output', level: 'info', text: 'Approximate context window usage' });
    event({ type: 'output', level: 'info', text: '$ 0.0000      462 tokens total' });
    event({ type: 'output', level: 'error', text: 'Unable to commit' });
    event({ type: 'output', level: 'error', text: 'git failed' });
    event({ type: 'text_delta', message: 1, text: 'reply' });
    event({ type: 'output', level: 'info', text: 'Applied edit to hello.py' });

    // Assert
    expect(items.filter((i) => i.kind === 'note')).toEqual([
      { kind: 'note', text: 'Approximate context window usage\n$ 0.0000      462 tokens total', level: 'info' },
      { kind: 'note', text: 'Unable to commit\ngit failed', level: 'error' },
      { kind: 'note', text: 'Applied edit to hello.py', level: 'info' },
    ]);
  });

  it('asks a yes / no confirmation as a permission and answers yes or no', async () => {
    // Arrange
    const { protocol, items, writes, event } = ready();
    event({ type: 'request', id: 1, kind: 'confirm', question: 'Run shell command?', subject: 'pytest', options: ['yes', 'no'], default: 'yes' });
    event({ type: 'request', id: 2, kind: 'confirm', question: 'Create new file?', subject: 'b.py', options: ['yes', 'no'], default: 'yes' });
    const [first, second] = items.filter((i): i is PermissionItem => i.kind === 'permission');

    // Act
    await protocol.respondPermission(first, 'allow');
    await protocol.respondPermission(second, 'deny');

    // Assert
    expect(first).toMatchObject({ requestId: expect.stringMatching(/-request-1$/), toolName: 'Confirm', description: 'Run shell command?\npytest', input: { subject: 'pytest' } });
    expect(writes).toEqual([
      { type: 'response', id: 1, answer: 'yes' },
      { type: 'response', id: 2, answer: 'no' },
    ]);
  });

  it('asks a confirmation with more choices as a question and sends back the chosen option', async () => {
    // Arrange
    const { protocol, items, writes, event } = ready();
    event({ type: 'request', id: 3, kind: 'confirm', question: 'Add file to the chat?', subject: 'a.py', options: ['yes', 'no', 'all', 'skip', 'dont'], default: 'yes' });
    const item = items.find((i): i is QuestionItem => i.kind === 'question')!;

    // Act
    await protocol.answerQuestion!(item, { 'Add file to the chat?': "Don't ask again" });

    // Assert
    expect(item.questions[0]).toMatchObject({ kind: 'choice', description: 'a.py', options: ['Yes', 'No', 'Yes to all', 'Skip all', "Don't ask again"].map((label) => ({ label, description: '' })) });
    expect(writes).toEqual([{ type: 'response', id: 3, answer: 'dont' }]);
  });

  it('answers no when a confirmation question is declined', async () => {
    // Arrange
    const { protocol, items, writes, event } = ready();
    event({ type: 'request', id: 4, kind: 'confirm', question: 'Add URL to the chat?', subject: 'https://example.com', options: ['yes', 'no', 'dont'] });
    const item = items.find((i): i is QuestionItem => i.kind === 'question')!;

    // Act
    await protocol.answerQuestion!(item, null);

    // Assert
    expect(writes).toEqual([{ type: 'response', id: 4, answer: 'no' }]);
  });

  it('asks a text prompt and sends the typed text, or nothing so that aider uses its default', async () => {
    // Arrange
    const { protocol, items, writes, event } = ready();
    event({ type: 'request', id: 5, kind: 'prompt', question: 'Commit message:', subject: '', default: 'fix' });
    event({ type: 'request', id: 6, kind: 'prompt', question: 'Name?', subject: '', default: 'x' });
    const [typed, declined] = items.filter((i): i is QuestionItem => i.kind === 'question');

    // Act
    await protocol.answerQuestion!(typed, { 'Commit message:': 'Fix the greeting' });
    await protocol.answerQuestion!(declined, null);

    // Assert
    expect(typed.questions[0]).toMatchObject({ kind: 'text', placeholder: 'fix' });
    expect(writes).toEqual([
      { type: 'response', id: 5, text: 'Fix the greeting' },
      { type: 'response', id: 6 },
    ]);
  });

  it('cancels the questions that aider withdrew, and the ones still open at the end of the turn', async () => {
    // Arrange
    const { protocol, items, writes, event } = ready();
    await protocol.send('!pytest');
    event({ type: 'request', id: 7, kind: 'confirm', question: 'Add output to the chat?', options: ['yes', 'no'] });
    event({ type: 'request', id: 8, kind: 'confirm', question: 'Fix the tests?', options: ['yes', 'no'] });
    const [withdrawn, open] = items.filter((i): i is PermissionItem => i.kind === 'permission');

    // Act
    event({ type: 'request_cancelled', id: 7 });
    event({ type: 'turn_end', interrupted: true, ...STATE });
    await protocol.respondPermission(withdrawn, 'allow');
    await protocol.respondPermission(open, 'allow');

    // Assert
    expect(withdrawn.decision).toBe('cancelled');
    expect(open.decision).toBe('cancelled');
    expect(writes.filter((w) => w.type === 'response')).toEqual([]);
  });

  it('does not mix up a request of a restarted aider with one of the same number left on the screen', () => {
    // Arrange: 前のプロセスの問い 1 が答えないまま画面に残っている
    const first = ready();
    first.event({ type: 'request', id: 1, kind: 'confirm', question: 'Old question?', options: ['yes', 'no'] });
    const second = setup();
    second.items.push(...first.items);
    ready(second);
    second.event({ type: 'request', id: 1, kind: 'confirm', question: 'New question?', options: ['yes', 'no'] });

    // Act
    second.event({ type: 'request_cancelled', id: 1 });

    // Assert
    const [old, fresh] = second.items.filter((i): i is PermissionItem => i.kind === 'permission');
    expect(old.decision).toBeNull();
    expect(fresh.decision).toBe('cancelled');
    expect(old.requestId).not.toBe(fresh.requestId);
  });

  it('reopens a confirmation whose answer could not be written', async () => {
    // Arrange
    const { protocol, items, state, event } = ready();
    event({ type: 'request', id: 1, kind: 'confirm', question: 'Run shell command?', options: ['yes', 'no'] });
    const item = items.find((i): i is PermissionItem => i.kind === 'permission')!;
    item.decision = 'allow';
    state.writable = false;

    // Act
    await protocol.respondPermission(item, 'allow');

    // Assert
    expect(item.decision).toBeNull();
  });

  it('keeps a confirmation closed when aider withdrew it while the answer was being written', async () => {
    // Arrange
    const { protocol, items, state, event } = ready();
    event({ type: 'request', id: 1, kind: 'confirm', question: 'Run shell command?', options: ['yes', 'no'] });
    const item = items.find((i): i is PermissionItem => i.kind === 'permission')!;
    item.decision = 'allow';
    let release = () => {};
    state.gate = new Promise((resolve) => (release = resolve));
    state.writable = false;

    // Act
    const responding = protocol.respondPermission(item, 'allow');
    event({ type: 'request_cancelled', id: 1 });
    release();
    await responding;

    // Assert
    expect(item.decision).toBe('cancelled');
  });

  it('shows an auto commit as a Commit tool with its diff', () => {
    // Arrange
    const { items, event } = ready();

    // Act
    event({ type: 'commit', hash: 'abc1234', message: 'feat: Print hello world', diff: 'diff --git a/hello.py b/hello.py\n-print("hi")\n+print("hello world")' });

    // Assert
    expect(items).toEqual([
      expect.objectContaining({ kind: 'tool_use', name: 'Commit', input: { hash: 'abc1234', message: 'feat: Print hello world' }, result: expect.stringContaining('+print("hello world")'), isError: false }),
    ]);
  });

  it('shows a reply that was not streamed (--no-stream) as one text item', async () => {
    // Arrange
    const { protocol, items, event } = ready();
    await protocol.send('hello');

    // Act
    event({ type: 'assistant', text: 'Hi there.\n' });
    event({ type: 'turn_end', interrupted: false, ...STATE });

    // Assert
    expect(items[0]).toEqual({ kind: 'text', text: 'Hi there.', streaming: false });
    expect(items.find((i) => i.kind === 'result')).toMatchObject({ finalText: 'Hi there.' });
  });

  it('shows the reason when the bridge cannot load aider', () => {
    // Arrange
    const { items, state, event } = setup();

    // Act
    event({ type: 'fatal', message: 'aider-bridge: cannot load aider in /usr/bin/python3: No module named aider' });

    // Assert
    expect(state.ready).toBe(false);
    expect(items).toEqual([{ kind: 'note', text: 'aider-bridge: cannot load aider in /usr/bin/python3: No module named aider', level: 'error' }]);
  });
});
