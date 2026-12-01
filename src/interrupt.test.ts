import { describe, expect, it } from 'vitest';
import { createClaudeProtocol } from './claude.ts';
import { createCodexProtocol } from './codex.ts';
import type { ChatHost, Item, ProtocolOptions } from './types.ts';

function createHost() {
  const items: Item[] = [];
  const written: any[] = [];
  const state = { busy: true, restarts: [] as string[], interruptFailures: 0 };
  const host: ChatHost = {
    items,
    push: (item) => void items.push(item),
    note: (text, level = 'info') => void items.push({ kind: 'note', text, level }),
    scrollToBottom: () => {},
    write: async (payload) => {
      written.push(payload);
      return true;
    },
    setBusy: (value) => void (state.busy = value),
    setReady: () => {},
    setSession: () => {},
    setUsage: () => {},
    setWorkingDirectory: () => {},
    setCommands: () => {},
    setModels: () => {},
    clear: () => void items.splice(0),
    restart: (note) => void state.restarts.push(note),
    interruptFailed: (text) => {
      state.interruptFailures++;
      items.push({ kind: 'note', text, level: 'error' });
    },
  };
  return { host, items, written, state };
}

const options: ProtocolOptions = { resume: null, readClaudeSessions: async () => '' };
const notes = (items: Item[]) => items.filter((item) => item.kind === 'note').map((item) => item.kind === 'note' && item.text);

describe('Claude の中止', () => {
  it('sends an interrupt control_request and reports the interrupted turn as a note, not an error', async () => {
    // Arrange
    const { host, items, written, state } = createHost();
    const protocol = createClaudeProtocol(host, options);
    await protocol.send('run something');
    protocol.handleMessage({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
    protocol.handleMessage({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'sleep 45' } }] } });

    // Act
    const sent = await protocol.interrupt();
    protocol.handleMessage({ type: 'control_response', response: { subtype: 'success', request_id: 'interrupt-1', response: {} } });
    protocol.handleMessage({ type: 'result', subtype: 'error_during_execution', is_error: true, result: null });

    // Assert
    expect(sent).toBe(true);
    expect(written.at(-1)).toEqual({ type: 'control_request', request_id: 'interrupt-1', request: { subtype: 'interrupt' } });
    expect(state.busy).toBe(false);
    expect(notes(items)).toEqual(['(interrupted)']);
    expect(items.some((item) => item.kind === 'note' && item.level === 'error')).toBe(false);
    const text = items.find((item) => item.kind === 'text');
    expect(text?.kind === 'text' && text.streaming).toBe(false);
    const tool = items.find((item) => item.kind === 'tool_use');
    expect(tool?.kind === 'tool_use' && tool.result).toBe('(interrupted)');
  });

  it('still reports errors of a later turn after an interrupt that arrived when nothing was running', async () => {
    // Arrange
    const { host, items } = createHost();
    const protocol = createClaudeProtocol(host, options);
    await protocol.interrupt();

    // Act
    await protocol.send('next');
    protocol.handleMessage({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom' });

    // Assert
    expect(items.some((item) => item.kind === 'note' && item.level === 'error' && item.text === 'boom')).toBe(true);
  });

  it('does not mark a turn as interrupted when it finished before the interrupt took effect', async () => {
    // Arrange
    const { host, items } = createHost();
    const protocol = createClaudeProtocol(host, options);
    await protocol.send('quick');
    await protocol.interrupt();

    // Act
    protocol.handleMessage({ type: 'result', subtype: 'success', is_error: false, result: 'done' });

    // Assert
    expect(notes(items)).toEqual([]);
  });

  it('keeps the error of a turn that failed while the interrupt was pending', async () => {
    // Arrange
    const { host, items } = createHost();
    const protocol = createClaudeProtocol(host, options);
    await protocol.send('fails');
    await protocol.interrupt();

    // Act
    protocol.handleMessage({ type: 'result', subtype: 'error_max_turns', is_error: true, result: 'max turns reached' });

    // Assert
    expect(notes(items)).toEqual(['(interrupted)', 'max turns reached']);
  });

  it('ignores the rejection of an earlier interrupt after Stop was pressed again', async () => {
    // Arrange
    const { host, items, state } = createHost();
    const protocol = createClaudeProtocol(host, options);
    await protocol.send('run something');
    await protocol.interrupt();
    await protocol.interrupt();

    // Act
    protocol.handleMessage({ type: 'control_response', response: { subtype: 'error', request_id: 'interrupt-1', error: 'late' } });
    protocol.handleMessage({ type: 'result', subtype: 'error_during_execution', is_error: true, result: null });

    // Assert
    expect(state.interruptFailures).toBe(0);
    expect(notes(items)).toEqual(['(interrupted)']);
  });

  it('reports a rejected interrupt', async () => {
    // Arrange
    const { host, items, state } = createHost();
    const protocol = createClaudeProtocol(host, options);
    await protocol.interrupt();

    // Act
    protocol.handleMessage({ type: 'control_response', response: { subtype: 'error', request_id: 'interrupt-1', error: 'no' } });

    // Assert
    expect(state.interruptFailures).toBe(1);
    expect(items.some((item) => item.kind === 'note' && item.level === 'error')).toBe(true);
  });
});

// thread/start の応答まで進めた Codex のプロトコル
async function startedCodex() {
  const context = createHost();
  const protocol = createCodexProtocol(context.host, options);
  protocol.start();
  await Promise.resolve();
  protocol.handleMessage({ id: context.written[0].id, result: {} });
  await new Promise((resolve) => setTimeout(resolve));
  const threadStart = context.written.find((payload) => payload.method === 'thread/start');
  protocol.handleMessage({ id: threadStart.id, result: { thread: { id: 'th1' } } });
  return { ...context, protocol };
}

describe('Codex の中止', () => {
  it('sends turn/interrupt with the turn id from turn/start and notes the interrupted turn', async () => {
    // Arrange
    const { protocol, items, written, state } = await startedCodex();
    await protocol.send('hello');
    const turnStart = written.find((payload) => payload.method === 'turn/start');
    protocol.handleMessage({ id: turnStart.id, result: { turn: { id: 'turn1' } } });

    // Act
    await protocol.interrupt();
    protocol.handleMessage({ method: 'turn/completed', params: { threadId: 'th1', turn: { id: 'turn1', status: 'interrupted' } } });

    // Assert
    expect(written.find((payload) => payload.method === 'turn/interrupt')?.params).toEqual({ threadId: 'th1', turnId: 'turn1' });
    expect(state.busy).toBe(false);
    expect(notes(items)).toEqual(['(interrupted)']);
    expect(state.restarts).toEqual([]);
  });

  it('waits for the turn id when stopped before turn/start answers', async () => {
    // Arrange
    const { protocol, written } = await startedCodex();
    await protocol.send('hello');
    await protocol.interrupt();
    expect(written.some((payload) => payload.method === 'turn/interrupt')).toBe(false);

    // Act
    protocol.handleMessage({ method: 'turn/started', params: { threadId: 'th1', turn: { id: 'turn1' } } });

    // Assert
    expect(written.find((payload) => payload.method === 'turn/interrupt')?.params).toEqual({ threadId: 'th1', turnId: 'turn1' });
  });

  it('restarts the process when a command was still running after the interrupt', async () => {
    // Arrange
    const { protocol, items, state } = await startedCodex();
    await protocol.send('hello');
    protocol.handleMessage({ method: 'turn/started', params: { threadId: 'th1', turn: { id: 'turn1' } } });
    protocol.handleMessage({ method: 'item/started', params: { threadId: 'th1', item: { type: 'commandExecution', id: 'c1', command: 'sleep 45', cwd: '/tmp' } } });

    // Act
    await protocol.interrupt();
    protocol.handleMessage({ method: 'turn/completed', params: { threadId: 'th1', turn: { id: 'turn1', status: 'interrupted' } } });

    // Assert
    expect(state.restarts).toHaveLength(1);
    const tool = items.find((item) => item.kind === 'tool_use');
    expect(tool?.kind === 'tool_use' && tool.result).toBe('(interrupted)');
  });

  it('cleans up an interrupted turn that ends with a terminal error instead of turn/completed', async () => {
    // Arrange
    const { protocol, items, state } = await startedCodex();
    await protocol.send('hello');
    protocol.handleMessage({ method: 'turn/started', params: { threadId: 'th1', turn: { id: 'turn1' } } });
    protocol.handleMessage({ method: 'item/started', params: { threadId: 'th1', item: { type: 'commandExecution', id: 'c1', command: 'sleep 45', cwd: '/tmp' } } });
    await protocol.interrupt();

    // Act
    protocol.handleMessage({ method: 'error', params: { threadId: 'th1', error: { message: 'stream closed' }, willRetry: false } });

    // Assert
    expect(state.busy).toBe(false);
    expect(state.restarts).toHaveLength(1);
    const tool = items.find((item) => item.kind === 'tool_use');
    expect(tool?.kind === 'tool_use' && tool.result).toBe('(interrupted)');
  });

  it('does not count commands of a turn that ended with an error toward a later interrupt', async () => {
    // Arrange
    const { protocol, written, state } = await startedCodex();
    await protocol.send('first');
    protocol.handleMessage({ method: 'turn/started', params: { threadId: 'th1', turn: { id: 'turn1' } } });
    protocol.handleMessage({ method: 'item/started', params: { threadId: 'th1', item: { type: 'commandExecution', id: 'c1', command: 'sleep 45', cwd: '/tmp' } } });
    protocol.handleMessage({ method: 'error', params: { threadId: 'th1', error: { message: 'boom' }, willRetry: false } });
    await protocol.send('second');
    protocol.handleMessage({ method: 'turn/started', params: { threadId: 'th1', turn: { id: 'turn2' } } });

    // Act
    await protocol.interrupt();
    protocol.handleMessage({ method: 'turn/completed', params: { threadId: 'th1', turn: { id: 'turn2', status: 'interrupted' } } });

    // Assert
    expect(written.find((payload) => payload.method === 'turn/interrupt')?.params).toEqual({ threadId: 'th1', turnId: 'turn2' });
    expect(state.restarts).toEqual([]);
  });

  it('does not restart when the command finished before the interrupt', async () => {
    // Arrange
    const { protocol, state } = await startedCodex();
    await protocol.send('hello');
    protocol.handleMessage({ method: 'turn/started', params: { threadId: 'th1', turn: { id: 'turn1' } } });
    const item = { type: 'commandExecution', id: 'c1', command: 'ls', cwd: '/tmp' };
    protocol.handleMessage({ method: 'item/started', params: { threadId: 'th1', item } });
    protocol.handleMessage({ method: 'item/completed', params: { threadId: 'th1', item: { ...item, status: 'completed', exitCode: 0, aggregatedOutput: '' } } });

    // Act
    await protocol.interrupt();
    protocol.handleMessage({ method: 'turn/completed', params: { threadId: 'th1', turn: { id: 'turn1', status: 'interrupted' } } });

    // Assert
    expect(state.restarts).toEqual([]);
  });
});

describe('Claude のターンの結果', () => {
  it('shows the cost of each turn, not the running total that total_cost_usd reports', () => {
    // Arrange
    const { host, items } = createHost();
    const protocol = createClaudeProtocol(host, options);

    // Act
    protocol.handleMessage({ type: 'result', subtype: 'success', num_turns: 1, duration_ms: 2000, total_cost_usd: 0.4184 });
    protocol.handleMessage({ type: 'result', subtype: 'success', num_turns: 1, duration_ms: 1000, total_cost_usd: 0.4312 });

    // Assert
    const summaries = items.filter((item) => item.kind === 'result').map((item) => item.kind === 'result' && item.summary);
    expect(summaries).toEqual(['success · 1 turns · 2.0s · $0.42', 'success · 1 turns · 1.0s · $0.01']);
  });
});
