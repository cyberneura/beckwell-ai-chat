import { describe, expect, it } from 'vitest';
import type { ChatHost, Item, ModelChoice, ProtocolOptions, SessionInfo, SlashCommand } from './types.ts';
import { createPiProtocol } from './pi.ts';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const MODEL = { id: 'gpt-5', name: 'GPT-5', provider: 'openai', api: 'openai-responses' };

function setup(options: Partial<ProtocolOptions> = {}) {
  const items: Item[] = [];
  const writes: any[] = [];
  const state = {
    busy: true,
    ready: false,
    started: 0,
    session: null as SessionInfo | null,
    models: [] as ModelChoice[],
    commands: [] as SlashCommand[],
  };
  const host: ChatHost = {
    items,
    push: (item) => void items.push(item),
    note: (text, level = 'info') => void items.push({ kind: 'note', text, level }),
    scrollToBottom: () => {},
    write: async (payload) => {
      writes.push(payload);
      return true;
    },
    setBusy: (busy) => void (state.busy = busy),
    turnStarted: () => void state.started++,
    setReady: (ready) => void (state.ready = ready),
    setSession: (session) => void (state.session = session),
    setUsage: () => {},
    setWorkingDirectory: () => {},
    setCommands: (commands) => void (state.commands = commands),
    setModels: (models) => void (state.models = models),
    clear: () => {},
    restart: () => {},
    interruptFailed: () => {},
  };
  const protocol = createPiProtocol(host, { resume: null, readClaudeSessions: async () => '', ...options });
  const sent = (type: string) => [...writes].reverse().find((w) => w.type === type);
  const respond = (type: string, data: unknown, success = true) =>
    protocol.handleMessage({ id: sent(type).id, type: 'response', command: type, success, ...(success ? { data } : { error: data }) });
  const event = (e: Record<string, unknown>) => protocol.handleMessage(e);
  return { protocol, items, writes, state, sent, respond, event };
}

async function started(options: Partial<ProtocolOptions> = {}) {
  const ctx = setup(options);
  ctx.protocol.start();
  await flush();
  ctx.respond('get_state', { model: MODEL, thinkingLevel: 'medium', sessionId: 'abc', isStreaming: false });
  await flush();
  return ctx;
}

describe('pi protocol', () => {
  it('starts a new reply when the app keeps the items of an earlier protocol', async () => {
    // Arrange
    const first = await started();
    first.event({ type: 'message_start', message: { role: 'assistant', content: [] } });
    first.event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Old reply' } });
    first.event({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Old reply' }] } });
    const second = setup({ replayHistory: false });
    second.items.push(...first.items);
    second.protocol.start();
    await flush();
    second.respond('get_state', { model: MODEL, thinkingLevel: 'medium', sessionId: 'abc' });
    await flush();

    // Act
    second.event({ type: 'message_start', message: { role: 'assistant', content: [] } });
    second.event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'New' } });

    // Assert
    expect(second.items.filter((i) => i.kind === 'text').map((i) => i.kind === 'text' && i.text)).toEqual(['Old reply', 'New']);
  });

  it('reads the session state, then the models and commands', async () => {
    // Arrange
    const { state, respond } = await started();

    // Act
    respond('get_available_models', { models: [MODEL, { id: 'gpt-5-mini', name: 'GPT-5 mini', provider: 'openai' }] });
    respond('get_commands', { commands: [{ name: 'skill:review', description: 'Review', source: 'skill' }] });
    await flush();

    // Assert
    expect(state.ready).toBe(true);
    expect(state.session).toEqual({ sessionId: 'abc', model: 'openai/gpt-5', detail: 'thinking medium' });
    expect(state.models).toEqual([
      { value: 'openai/gpt-5', label: 'GPT-5' },
      { value: 'openai/gpt-5-mini', label: 'GPT-5 mini' },
    ]);
    expect(state.commands).toEqual([{ name: 'skill:review', description: 'Review', argumentHint: '' }]);
  });

  it('says how to fix it when pi has no model', async () => {
    // Arrange
    const { protocol, items, respond } = setup();
    protocol.start();
    await flush();

    // Act
    respond('get_state', { model: { id: 'unknown', provider: 'unknown' }, sessionId: 'abc' });
    await flush();

    // Assert
    expect(items).toEqual([expect.objectContaining({ kind: 'note', level: 'error', text: expect.stringContaining('OPENAI_API_KEY') })]);
  });

  it('streams a reply, keeps the final text of each block, and ends the turn when pi settles', async () => {
    // Arrange
    const { protocol, items, state, sent, respond, event } = await started();
    const sending = protocol.send('hello');
    await flush();
    respond('prompt', { disposition: 'started' });
    await sending;

    // Act
    event({ type: 'agent_start' });
    event({ type: 'message_start', message: { role: 'user', content: 'hello' } });
    event({ type: 'message_start', message: { role: 'assistant', content: [] } });
    event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Greeting' } });
    event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'Hel' } });
    event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'lo' } });
    const streaming = structuredClone(items.find((i) => i.kind === 'text'));
    event({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Greeting.' }, { type: 'text', text: 'Hello!' }], usage: { totalTokens: 30, cost: { total: 0.0012 } }, stopReason: 'stop' },
    });
    event({ type: 'agent_end', messages: [], willRetry: false });
    event({ type: 'agent_settled', aborted: false });

    // Assert
    expect(sent('prompt')).toMatchObject({ type: 'prompt', message: 'hello' });
    expect(state.started).toBe(1);
    expect(streaming).toMatchObject({ text: 'Hello', streaming: true });
    expect(items.filter((i) => i.kind === 'user')).toEqual([]);
    expect(items.find((i) => i.kind === 'thinking')).toMatchObject({ text: 'Greeting.', streaming: false });
    expect(items.find((i) => i.kind === 'text')).toMatchObject({ text: 'Hello!', streaming: false });
    const result = items.find((i) => i.kind === 'result');
    expect(result).toMatchObject({ finalText: 'Hello!' });
    expect(result?.kind === 'result' && result.summary).toMatch(/^completed · [\d.]+s · 30 tokens · \$0\.0012$/);
    expect(state.busy).toBe(false);
  });

  it('shows a tool from its start to its result', async () => {
    // Arrange
    const { protocol, items, event } = await started();
    void protocol.send('list');

    // Act
    event({ type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'bash', args: { command: 'ls' } });
    const running = structuredClone(items.find((i) => i.kind === 'tool_use'));
    event({ type: 'tool_execution_end', toolCallId: 'call_1', toolName: 'bash', result: { content: [{ type: 'text', text: 'a.txt' }], details: {} }, isError: false });
    event({ type: 'tool_execution_start', toolCallId: 'call_2', toolName: 'read', args: { path: 'missing' } });
    event({ type: 'tool_execution_end', toolCallId: 'call_2', toolName: 'read', result: { content: [{ type: 'text', text: 'ENOENT' }] }, isError: true });

    // Assert
    expect(running).toMatchObject({ name: 'bash', input: { command: 'ls' }, result: null });
    expect(items.filter((i) => i.kind === 'tool_use')).toEqual([
      { kind: 'tool_use', toolUseId: 'call_1', name: 'bash', input: { command: 'ls' }, result: 'a.txt', isError: false },
      { kind: 'tool_use', toolUseId: 'call_2', name: 'read', input: { path: 'missing' }, result: 'ENOENT', isError: true },
    ]);
  });

  it('aborts and closes what was left running', async () => {
    // Arrange
    const { protocol, items, state, writes, event } = await started();
    void protocol.send('long');
    event({ type: 'message_start', message: { role: 'assistant', content: [] } });
    event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Work' } });
    event({ type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'bash', args: { command: 'sleep 60' } });

    // Act
    const ok = await protocol.interrupt();
    event({ type: 'agent_settled', aborted: true });

    // Assert
    expect(ok).toBe(true);
    expect(writes[writes.length - 1]).toMatchObject({ type: 'abort' });
    expect(items.find((i) => i.kind === 'tool_use')).toMatchObject({ result: '(interrupted)', isError: true });
    expect(items.find((i) => i.kind === 'text')).toMatchObject({ streaming: false });
    expect(items.find((i) => i.kind === 'result')).toMatchObject({ finalText: undefined });
    expect(items[items.length - 1]).toEqual({ kind: 'note', text: '(interrupted)', level: 'info' });
    expect(state.busy).toBe(false);
  });

  it('frees the input when a prompt was handled without running the agent', async () => {
    // Arrange
    const { protocol, state, respond } = await started();

    // Act
    const sending = protocol.send('/mcp');
    await flush();
    respond('prompt', { disposition: 'handled' });
    await sending;

    // Assert
    expect(state.busy).toBe(false);
  });

  it('reports a rejected prompt and frees the input', async () => {
    // Arrange
    const { protocol, items, state, respond } = await started();

    // Act
    const sending = protocol.send('hi');
    await flush();
    respond('prompt', 'No API key found for openai', false);
    await sending;

    // Assert
    expect(state.busy).toBe(false);
    expect(state.started).toBe(0);
    expect(items).toEqual([{ kind: 'note', text: 'No API key found for openai', level: 'error' }]);
  });

  it('replays the messages of a resumed session', async () => {
    // Arrange
    const { items, state, respond } = await started({ resume: 'abc' });

    // Act
    respond('get_messages', {
      messages: [
        { role: 'user', content: 'list files', timestamp: 1 },
        { role: 'assistant', content: [{ type: 'toolCall', id: 'call_1', name: 'bash', arguments: { command: 'ls' } }], stopReason: 'toolUse' },
        { role: 'toolResult', toolCallId: 'call_1', toolName: 'bash', content: [{ type: 'text', text: 'a.txt' }], isError: false },
        { role: 'assistant', content: [{ type: 'text', text: 'One file.' }], stopReason: 'stop' },
      ],
    });
    await flush();

    // Assert
    expect(items.map((i) => i.kind)).toEqual(['user', 'tool_use', 'text', 'note']);
    expect(items[1]).toMatchObject({ toolUseId: 'call_1', input: { command: 'ls' }, result: 'a.txt', isError: false });
    expect(items[2]).toMatchObject({ text: 'One file.', streaming: false });
    expect(state.ready).toBe(true);
  });

  it('switches the model by provider and ID', async () => {
    // Arrange
    const { protocol, state, sent, respond } = await started();

    // Act
    const switching = protocol.setModel!('openai/gpt-5-mini');
    await flush();
    respond('set_model', { id: 'gpt-5-mini', provider: 'openai' });
    await switching;

    // Assert
    expect(sent('set_model')).toMatchObject({ provider: 'openai', modelId: 'gpt-5-mini' });
    expect(state.session?.model).toBe('openai/gpt-5-mini');
  });

  it('turns an extension\'s confirm into a permission and its select into a question', async () => {
    // Arrange
    const { protocol, items, writes, event } = await started();
    event({ type: 'extension_ui_request', id: 'u1', method: 'confirm', title: 'Allow dangerous command?', message: 'rm -rf build' });
    event({ type: 'extension_ui_request', id: 'u2', method: 'select', title: 'Pick one', options: ['Allow', 'Block'] });
    const permission = items.find((i) => i.kind === 'permission');
    const question = items.find((i) => i.kind === 'question');

    // Act
    await protocol.respondPermission(permission as any, 'deny');
    await protocol.answerQuestion!(question as any, { 'Pick one': 'Block' });

    // Assert
    expect(permission).toMatchObject({ toolName: 'Confirm', description: 'Allow dangerous command?: rm -rf build' });
    expect(question).toMatchObject({ questions: [{ question: 'Pick one', kind: 'choice', options: [{ label: 'Allow' }, { label: 'Block' }] }] });
    expect(writes.slice(-2)).toEqual([
      { type: 'extension_ui_response', id: 'u1', confirmed: false },
      { type: 'extension_ui_response', id: 'u2', value: 'Block' },
    ]);
  });

  it('closes an extension\'s question when pi stops waiting for it', async () => {
    // Arrange
    const { items, event } = await started();

    // Act
    event({ type: 'extension_ui_request', id: 'u1', method: 'input', title: 'Name?', timeout: 5 });
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Assert
    expect(items.find((i) => i.kind === 'question')).toMatchObject({ decision: 'cancelled' });
    expect(items[items.length - 1]).toEqual({ kind: 'note', text: 'pi stopped waiting for the answer', level: 'info' });
  });
});
