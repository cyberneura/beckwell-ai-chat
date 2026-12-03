import { describe, expect, it } from 'vitest';
import type { ChatHost, Item, ModelChoice, ProtocolOptions, SessionInfo, SlashCommand } from './types.ts';
import { createAcpProtocol } from './acp.ts';

// 実測 (OpenCode 1.19.6 の `opencode acp`) の応答の形に合わせている
const SESSION_ID = 'ses_1';
const CONFIG_OPTIONS = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'opencode/big-pickle',
    options: [
      { value: 'opencode/big-pickle', name: 'OpenCode/Big Pickle' },
      { value: 'openai/gpt-5', name: 'OpenAI/GPT-5' },
    ],
  },
  { id: 'mode', name: 'Session Mode', category: 'mode', type: 'select', currentValue: 'build', options: [] },
];

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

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
    cwd: '',
    usage: null as string | null,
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
    setUsage: (usage) => void (state.usage = usage),
    setWorkingDirectory: (cwd) => void (state.cwd = cwd),
    setCommands: (commands) => void (state.commands = commands),
    setModels: (models) => void (state.models = models),
    clear: () => {},
    restart: () => {},
    interruptFailed: () => {},
  };
  const protocol = createAcpProtocol(host, { resume: null, readClaudeSessions: async () => '', ...options }, { agentName: 'OpenCode' });
  // 最後に送った、その method の要求
  const sent = (method: string) => [...writes].reverse().find((w) => w.method === method);
  const reply = (method: string, result: unknown) => protocol.handleMessage({ jsonrpc: '2.0', id: sent(method).id, result });
  const update = (update: Record<string, unknown>) => protocol.handleMessage({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SESSION_ID, update } });
  return { protocol, items, writes, state, sent, reply, update };
}

async function startNew(options: Partial<ProtocolOptions> = {}, cwd: string | null = '/workspace') {
  const ctx = setup(options);
  ctx.protocol.start({ cwd });
  await flush();
  ctx.reply('initialize', { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {} } } });
  await flush();
  ctx.reply('session/new', { sessionId: SESSION_ID, configOptions: CONFIG_OPTIONS });
  await flush();
  return ctx;
}

describe('ACP protocol', () => {
  it('starts a session in the working directory and reports the model choices', async () => {
    // Act
    const { state, sent } = await startNew();

    // Assert
    expect(sent('initialize').params.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    expect(sent('session/new').params).toEqual({ cwd: '/workspace', mcpServers: [] });
    expect(state.ready).toBe(true);
    expect(state.session).toEqual({ sessionId: SESSION_ID, model: 'opencode/big-pickle', detail: 'build' });
    expect(state.models.map((m) => m.value)).toEqual(['opencode/big-pickle', 'openai/gpt-5']);
    expect(state.cwd).toBe('/workspace');
  });

  it('starts in the agent\'s own directory when it is unknown and learns it from the session list', async () => {
    // Arrange
    const { state, sent, reply } = await startNew({}, null);

    // Act
    reply('session/list', { sessions: [{ sessionId: SESSION_ID, cwd: '/home/agent', title: 't', updatedAt: '2026-12-03T10:00:00.000Z' }] });
    await flush();

    // Assert
    expect(sent('session/new').params.cwd).toBe('.');
    expect(state.cwd).toBe('/home/agent');
  });

  it('accepts messages before the session list answers, and lists past sessions only for the real directory', async () => {
    // Arrange
    const { protocol, state, reply, writes } = await startNew({}, null);
    const readyBefore = state.ready;
    const listing = protocol.listSessions!();
    await flush();
    const listRequestsBefore = writes.filter((w) => w.method === 'session/list').length;

    // Act
    reply('session/list', { sessions: [{ sessionId: SESSION_ID, cwd: '/home/agent' }] });
    await flush();
    reply('session/list', { sessions: [] });
    await listing;

    // Assert
    expect(readyBefore).toBe(true);
    expect(listRequestsBefore).toBe(1);
    expect(writes.filter((w) => w.method === 'session/list').at(-1).params).toEqual({ cwd: '/home/agent' });
  });

  it('lets the agent resolve a directory that is not absolute, such as ~/workspace from the target settings', async () => {
    // Act
    const { sent } = await startNew({}, '~/workspace');

    // Assert
    expect(sent('session/new').params.cwd).toBe('.');
  });

  it('keeps tool output sent before the completed status, and output sent after it', async () => {
    // Arrange
    const { items, update } = await startNew();
    update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'ls', kind: 'execute', status: 'pending' });
    update({ sessionUpdate: 'tool_call', toolCallId: 't2', title: 'pwd', kind: 'execute', status: 'pending' });

    // Act
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'a.txt' } }] });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'completed' });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't2', content: [{ type: 'content', content: { type: 'text', text: '/workspace' } }] });

    // Assert
    expect(items.filter((i) => i.kind === 'tool_use').map((i) => i.kind === 'tool_use' && i.result)).toEqual(['a.txt', '/workspace']);
  });

  it('answers a waiting permission with cancelled when the turn is stopped', async () => {
    // Arrange
    const { protocol, items, writes } = await startNew();
    protocol.handleMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'session/request_permission',
      params: { sessionId: SESSION_ID, toolCall: { toolCallId: 't1', title: 'rm x', kind: 'execute' }, options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow' }] },
    });

    // Act
    const ok = await protocol.interrupt();

    // Assert
    expect(ok).toBe(true);
    expect(writes.slice(-2)).toEqual([
      { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: SESSION_ID } },
      { jsonrpc: '2.0', id: 7, result: { outcome: { outcome: 'cancelled' } } },
    ]);
    expect(items.find((i) => i.kind === 'permission')).toMatchObject({ decision: 'cancelled' });
  });

  it('says so when Allow can only be answered with a remembered choice', async () => {
    // Arrange
    const { protocol, items, writes } = await startNew();
    protocol.handleMessage({
      jsonrpc: '2.0',
      id: 0,
      method: 'session/request_permission',
      params: {
        sessionId: SESSION_ID,
        toolCall: { toolCallId: 't1', title: 'rm -rf build', kind: 'execute' },
        options: [
          { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
          { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
        ],
      },
    });
    const permission = items.find((i) => i.kind === 'permission');

    // Act
    await protocol.respondPermission(permission as any, 'allow');

    // Assert
    expect(permission).toMatchObject({ description: '(Allow is remembered) rm -rf build' });
    expect(writes[writes.length - 1]).toEqual({ jsonrpc: '2.0', id: 0, result: { outcome: { outcome: 'selected', optionId: 'always' } } });
  });

  it('tells that the default model comes back only after a restart, and reports a refused switch', async () => {
    // Arrange
    const { protocol, items, writes } = await startNew();
    const before = writes.length;

    // Act
    await protocol.setModel!('');
    const switching = protocol.setModel!('openai/none');
    await flush();
    protocol.handleMessage({ jsonrpc: '2.0', id: writes[writes.length - 1].id, error: { code: -32602, message: 'Unknown model' } });
    await switching;

    // Assert
    expect(writes.length).toBe(before + 1);
    expect(items.map((i) => i.kind === 'note' && i.text)).toEqual([
      'OpenCode switches back to its default model when the session restarts',
      'Could not switch the model to openai/none: Unknown model',
    ]);
  });

  it('switches to the requested model after the session starts, before accepting messages', async () => {
    // Arrange
    const { state, sent, reply } = await startNew({ model: 'openai/gpt-5' });
    expect(state.ready).toBe(false);

    // Act
    reply('session/set_config_option', { configOptions: [{ ...CONFIG_OPTIONS[0], currentValue: 'openai/gpt-5' }] });
    await flush();

    // Assert
    expect(sent('session/set_config_option').params).toEqual({ sessionId: SESSION_ID, configId: 'model', value: 'openai/gpt-5' });
    expect(state.session?.model).toBe('openai/gpt-5');
    expect(state.ready).toBe(true);
  });

  it('joins the streamed chunks per message and ends the turn on the prompt response', async () => {
    // Arrange
    const { protocol, items, state, sent, reply, update } = await startNew();
    await protocol.send('hello');

    // Act
    update({ sessionUpdate: 'agent_thought_chunk', messageId: 'r1', content: { type: 'text', text: 'The user' } });
    update({ sessionUpdate: 'agent_thought_chunk', messageId: 'r1', content: { type: 'text', text: ' greets.' } });
    update({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Hi' } });
    update({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: ' there' } });
    reply('session/prompt', { stopReason: 'end_turn', usage: { totalTokens: 42 } });

    // Assert
    expect(sent('session/prompt').params).toEqual({ sessionId: SESSION_ID, prompt: [{ type: 'text', text: 'hello' }] });
    expect(state.started).toBe(1);
    expect(items.filter((i) => i.kind === 'thinking')).toEqual([{ kind: 'thinking', id: 'r1', text: 'The user greets.', streaming: false }]);
    expect(items.filter((i) => i.kind === 'text')).toEqual([{ kind: 'text', id: 'm1', text: 'Hi there', streaming: false }]);
    const result = items.find((i) => i.kind === 'result');
    expect(result).toMatchObject({ kind: 'result', finalText: 'Hi there' });
    expect(result?.kind === 'result' && result.summary).toMatch(/^end_turn · [\d.]+s · 42 tokens$/);
    expect(state.busy).toBe(false);
  });

  it('follows a tool call from its title to the completed output', async () => {
    // Arrange
    const { protocol, items, update } = await startNew();
    await protocol.send('list files');

    // Act
    update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'bash', kind: 'execute', status: 'pending', rawInput: {} });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'in_progress', kind: 'execute', title: 'ls -la', rawInput: { command: 'ls -la', cwd: '/workspace' } });
    const running = structuredClone(items.find((i) => i.kind === 'tool_use'));
    update({
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      status: 'completed',
      title: 'ls -la',
      content: [{ type: 'content', content: { type: 'text', text: 'total 8\n' } }],
      rawOutput: { output: 'total 8\n', metadata: { exit: 0 } },
    });

    // Assert
    expect(running).toMatchObject({ name: 'Shell', input: { command: 'ls -la' }, result: null });
    expect(items.filter((i) => i.kind === 'tool_use')).toEqual([
      { kind: 'tool_use', toolUseId: 't1', name: 'Shell', input: { command: 'ls -la', cwd: '/workspace', description: 'ls -la' }, result: 'total 8\n', isError: false },
    ]);
  });

  it('marks a command that exited with a non-zero status as an error', async () => {
    // Arrange
    const { protocol, items, update } = await startNew();
    await protocol.send('run');

    // Act
    update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'false', kind: 'execute', status: 'pending', rawInput: { command: 'false' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawOutput: { output: '', metadata: { exit: 1 } } });

    // Assert
    expect(items.find((i) => i.kind === 'tool_use')).toMatchObject({ isError: true });
  });

  it('asks for permission and answers with the option the agent offered', async () => {
    // Arrange
    const { protocol, items, writes } = await startNew();
    await protocol.send('write a file');
    const ask = (id: number) =>
      protocol.handleMessage({
        jsonrpc: '2.0',
        id,
        method: 'session/request_permission',
        params: {
          sessionId: SESSION_ID,
          toolCall: { toolCallId: `t${id}`, title: '/workspace/hello.txt', kind: 'edit', rawInput: { filepath: '/workspace/hello.txt', diff: '+hi' } },
          options: [
            { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
            { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
          ],
        },
      });
    ask(0);
    ask(1);
    const permissions = items.filter((i) => i.kind === 'permission');

    // Act
    await protocol.respondPermission(permissions[0] as any, 'allow');
    await protocol.respondPermission(permissions[1] as any, 'deny');

    // Assert
    expect(permissions[0]).toMatchObject({ requestId: 0, toolName: 'Edit', description: '/workspace/hello.txt' });
    expect(writes.slice(-2)).toEqual([
      { jsonrpc: '2.0', id: 0, result: { outcome: { outcome: 'selected', optionId: 'once' } } },
      { jsonrpc: '2.0', id: 1, result: { outcome: { outcome: 'selected', optionId: 'reject' } } },
    ]);
  });

  it('tells the agent its request is unsupported without a note for file writes, and does not take it for a reply', async () => {
    // Arrange
    const { protocol, items, writes, state } = await startNew();
    await protocol.send('write');
    const promptId = writes[writes.length - 1].id;

    // Act: エージェントの要求の id は、こちらの要求の id と重なることがある
    protocol.handleMessage({ jsonrpc: '2.0', id: promptId, method: 'fs/write_text_file', params: { sessionId: SESSION_ID, path: '/workspace/a', content: 'x' } });

    // Assert
    expect(writes[writes.length - 1]).toMatchObject({ id: promptId, error: { code: -32601 } });
    expect(items.some((i) => i.kind === 'note')).toBe(false);
    expect(state.busy).toBe(true);
  });

  it('replays a resumed session as finished items', async () => {
    // Arrange
    const { protocol, items, state, sent, reply, update } = setup({ resume: SESSION_ID });
    protocol.start({ cwd: '/workspace' });
    await flush();
    reply('initialize', { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } });
    await flush();

    // Act
    update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Create ' } });
    update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello.txt' } });
    update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'workspace/hello.txt', kind: 'edit', status: 'pending', rawInput: { filePath: '/workspace/hello.txt' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Wrote file successfully.' } }] });
    update({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Created.' } });
    reply('session/load', { configOptions: CONFIG_OPTIONS });
    await flush();

    // Assert
    expect(sent('session/load').params).toEqual({ sessionId: SESSION_ID, cwd: '/workspace', mcpServers: [] });
    expect(items.map((i) => i.kind)).toEqual(['user', 'tool_use', 'text', 'note']);
    expect(items[0]).toEqual({ kind: 'user', text: 'Create hello.txt' });
    expect(items[2]).toMatchObject({ text: 'Created.', streaming: false });
    expect(state.ready).toBe(true);
  });

  it('drops the replayed conversation when the app keeps its own and only session/load can resume', async () => {
    // Arrange
    const { protocol, items, state, sent, reply, update } = setup({ resume: SESSION_ID, replayHistory: false });
    protocol.start({ cwd: '/workspace' });
    await flush();
    reply('initialize', { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } });
    await flush();

    // Act
    update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Create hello.txt' } });
    update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'hello.txt', kind: 'edit', status: 'completed' });
    update({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'Created.' } });
    reply('session/load', { configOptions: CONFIG_OPTIONS });
    await flush();
    update({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: 'Next.' } });

    // Assert
    expect(sent('session/load')).toBeTruthy();
    expect(items.map((i) => i.kind)).toEqual(['note', 'text']);
    expect(items[1]).toMatchObject({ text: 'Next.' });
    expect(state.ready).toBe(true);
  });

  it('does not show the user\'s own message again outside a replay', async () => {
    // Arrange
    const { protocol, items, update } = await startNew();
    await protocol.send('hello');

    // Act
    update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello' } });

    // Assert
    expect(items.some((i) => i.kind === 'user')).toBe(false);
  });

  it('cancels the turn and closes the items left running', async () => {
    // Arrange
    const { protocol, items, state, sent, reply, update } = await startNew();
    await protocol.send('count');
    update({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: '1\n2' } });
    update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'sleep', kind: 'execute', status: 'in_progress', rawInput: { command: 'sleep 9' } });

    // Act
    const ok = await protocol.interrupt();
    reply('session/prompt', { stopReason: 'cancelled' });

    // Assert
    expect(ok).toBe(true);
    expect(sent('session/cancel')).toEqual({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: SESSION_ID } });
    expect(items.find((i) => i.kind === 'tool_use')).toMatchObject({ result: '(interrupted)', isError: true });
    expect(items.find((i) => i.kind === 'text')).toMatchObject({ streaming: false });
    expect(items.find((i) => i.kind === 'result')).toMatchObject({ finalText: undefined });
    expect(items[items.length - 1]).toEqual({ kind: 'note', text: '(interrupted)', level: 'info' });
    expect(state.busy).toBe(false);
  });

  it('lists the other sessions in the same directory, newest first as the agent sends them', async () => {
    // Arrange
    const { protocol, sent, reply } = await startNew();

    // Act
    const listing = protocol.listSessions();
    await flush();
    reply('session/list', {
      sessions: [
        { sessionId: SESSION_ID, cwd: '/workspace', title: 'current', updatedAt: '2026-12-03T10:30:00.000Z' },
        { sessionId: 'ses_0', cwd: '/workspace', title: ' Older ', updatedAt: '2026-12-03T10:00:00.000Z' },
      ],
    });

    // Assert
    expect(sent('session/list').params).toEqual({ cwd: '/workspace' });
    expect(await listing).toEqual([{ id: 'ses_0', title: 'Older', updatedAt: Date.parse('2026-12-03T10:00:00.000Z') / 1000 }]);
  });

  it('reports the slash commands the agent offers', async () => {
    // Arrange
    const { state, update } = await startNew();

    // Act
    update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'review', description: 'review changes', input: { hint: '[commit|branch]' } }] });

    // Assert
    expect(state.commands).toEqual([{ name: 'review', description: 'review changes', argumentHint: '[commit|branch]' }]);
  });
});
