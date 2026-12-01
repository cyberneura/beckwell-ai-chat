import { describe, expect, it } from 'vitest';
import { createClaudeProtocol } from './claude.ts';
import { createCodexProtocol } from './codex.ts';
import type { ChatHost, Item, ProtocolOptions } from './types.ts';

function createHost() {
  const items: Item[] = [];
  const written: any[] = [];
  const state = { busy: true, started: 0, usage: null as string | null, cwd: null as string | null };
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
    turnStarted: () => void state.started++,
    setReady: () => {},
    setSession: () => {},
    setUsage: (usage) => void (state.usage = usage),
    setWorkingDirectory: (cwd) => void (state.cwd = cwd),
    setCommands: () => {},
    setModels: () => {},
    clear: () => void items.splice(0),
    restart: () => {},
    interruptFailed: () => {},
  };
  return { host, items, written, state };
}

const options: ProtocolOptions = { resume: null, readClaudeSessions: async () => '' };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const results = (items: Item[]) => items.filter((item) => item.kind === 'result');

describe('Claude のターンの結果', () => {
  it('送れたら turnStarted を呼び、成功した result の本文を finalText にする', async () => {
    const { host, items, state } = createHost();
    const protocol = createClaudeProtocol(host, options);
    await protocol.send('hello');
    expect(state.started).toBe(1);

    protocol.handleMessage({ type: 'result', subtype: 'success', result: 'done', num_turns: 1, duration_ms: 1000, total_cost_usd: 0.01 });
    expect(results(items)[0]).toMatchObject({ finalText: 'done' });
  });

  it('失敗した result には finalText を付けない', () => {
    const { host, items } = createHost();
    const protocol = createClaudeProtocol(host, options);
    protocol.handleMessage({ type: 'result', subtype: 'error_max_turns', result: 'partial', is_error: true, num_turns: 1, duration_ms: 1000 });
    expect(results(items)[0]).toMatchObject({ finalText: undefined });
  });

  it('利用枠は、届いた枠だけを出す', () => {
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, options);
    protocol.handleMessage({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { seven_day: { utilization: 0.43 } } } });
    expect(state.usage).toBe('7d 43%');
    protocol.handleMessage({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.25 }, seven_day: { utilization: 0.43 } } } });
    expect(state.usage).toBe('5h 25% · 7d 43%');
  });
});

describe('Codex のターンの結果', () => {
  async function startedCodex() {
    const context = createHost();
    const protocol = createCodexProtocol(context.host, options);
    protocol.start();
    await settle();
    protocol.handleMessage({ id: context.written[0].id, result: {} });
    await settle();
    const threadStart = context.written.find((payload) => payload.method === 'thread/start');
    protocol.handleMessage({ id: threadStart.id, result: { thread: { id: 'th1' }, cwd: '/work' } });
    return { ...context, protocol };
  }

  it('turn/start に cwd を渡し、通ったら turnStarted を呼んで作業ディレクトリを変える', async () => {
    const { protocol, written, state } = await startedCodex();
    expect(protocol.supportsWorkingDirectory).toBe(true);
    await protocol.send('hello', { cwd: '/other' });
    const turnStart = written.find((payload) => payload.method === 'turn/start');
    expect(turnStart.params.cwd).toBe('/other');

    protocol.handleMessage({ id: turnStart.id, result: { turn: { id: 'turn1' } } });
    expect(state.started).toBe(1);
    expect(state.cwd).toBe('/other');
  });

  it('最後の完了した答えを finalText にする', async () => {
    const { protocol, items, written } = await startedCodex();
    await protocol.send('hello');
    const turnStart = written.find((payload) => payload.method === 'turn/start');
    protocol.handleMessage({ id: turnStart.id, result: { turn: { id: 'turn1' } } });
    protocol.handleMessage({ method: 'item/completed', params: { threadId: 'th1', item: { type: 'agentMessage', id: 'm1', text: 'draft', phase: 'commentary' } } });
    protocol.handleMessage({ method: 'item/completed', params: { threadId: 'th1', item: { type: 'agentMessage', id: 'm2', text: 'answer' } } });
    protocol.handleMessage({ method: 'turn/completed', params: { threadId: 'th1', turn: { id: 'turn1', status: 'completed' } } });
    expect(results(items)[0]).toMatchObject({ finalText: 'answer' });
  });

  it('答えの後に別の項目が続いたら finalText にしない', async () => {
    const { protocol, items, written } = await startedCodex();
    await protocol.send('hello');
    const turnStart = written.find((payload) => payload.method === 'turn/start');
    protocol.handleMessage({ id: turnStart.id, result: { turn: { id: 'turn1' } } });
    protocol.handleMessage({ method: 'item/completed', params: { threadId: 'th1', item: { type: 'agentMessage', id: 'm1', text: 'answer' } } });
    protocol.handleMessage({ method: 'item/started', params: { threadId: 'th1', item: { type: 'commandExecution', id: 'c1', command: 'ls' } } });
    protocol.handleMessage({ method: 'turn/completed', params: { threadId: 'th1', turn: { id: 'turn1', status: 'completed' } } });
    expect(results(items)[0]).toMatchObject({ finalText: undefined });
  });

  it('replayHistory: false なら、続きから始めても過去のターンを並べない', async () => {
    const { host, items, written } = createHost();
    const protocol = createCodexProtocol(host, { ...options, resume: 'th-old', replayHistory: false });
    protocol.start();
    await settle();
    protocol.handleMessage({ id: written[0].id, result: {} });
    await settle();
    const resume = written.find((payload) => payload.method === 'thread/resume');
    protocol.handleMessage({
      id: resume.id,
      result: { thread: { id: 'th-old', turns: [{ id: 't', items: [{ type: 'userMessage', content: [{ type: 'text', text: 'old' }] }] }] }, cwd: '/work' },
    });
    expect(items.some((item) => item.kind === 'user')).toBe(false);
  });
});
