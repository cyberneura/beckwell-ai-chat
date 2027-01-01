import { describe, expect, it } from 'vitest';
import { createAcpProtocol } from './acp.ts';
import { createClaudeProtocol } from './claude.ts';
import { createCodexProtocol } from './codex.ts';
import type { ChatHost, ContextUsage, Item, RateLimitWindow } from './types.ts';

function createHost() {
  const items: Item[] = [];
  const written: any[] = [];
  const state = { usage: null as string | null, context: undefined as ContextUsage | null | undefined, limits: [] as RateLimitWindow[] };
  const host: ChatHost = {
    items,
    push: (item) => void items.push(item),
    note: (text, level = 'info') => void items.push({ kind: 'note', text, level }),
    scrollToBottom: () => {},
    write: async (payload) => (written.push(payload), true),
    setBusy: () => {},
    setReady: () => {},
    setSession: () => {},
    setUsage: (value) => void (state.usage = value),
    setRateLimits: (value) => void (state.limits = value),
    setContextUsage: (value) => void (state.context = value),
    setWorkingDirectory: () => {},
    setCommands: () => {},
    setModels: () => {},
    clear: () => void items.splice(0),
    restart: () => {},
    interruptFailed: () => {},
  };
  return { host, items, written, state };
}
const options = { resume: null, readClaudeSessions: async () => '' };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('Claude', () => {
  function setup(extra = {}) {
    const context = createHost();
    const protocol = createClaudeProtocol(context.host, { ...options, ...extra });
    const asked = () => context.written.filter((m) => m.request?.subtype === 'get_context_usage');
    const answer = async (totalTokens: number, maxTokens: number, request = asked().at(-1)) => {
      protocol.handleMessage({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id, response: { totalTokens, maxTokens, percentage: 1 } } });
      await settle();
    };
    const reply = (tokens: number, parent: string | null = null) =>
      protocol.handleMessage({ type: 'assistant', parent_tool_use_id: parent, message: { content: [], usage: { input_tokens: 2, cache_creation_input_tokens: 8, cache_read_input_tokens: tokens - 10, output_tokens: 99 } } });
    return { ...context, protocol, asked, answer, reply };
  }

  it('最初の応答で尋ね、ターンの途中は応答の使用量で進め、終わりに尋ね直す', async () => {
    const { state, asked, answer, reply, protocol } = setup();
    reply(20_000);
    reply(20_000);
    expect(asked()).toHaveLength(1);
    expect(asked()[0].request.detail).toBe('summary');
    expect(state.context).toBeUndefined();
    await answer(20_000, 400_000);
    reply(50_000);
    expect(state.context).toEqual({ usedTokens: 50_000, windowTokens: 400_000 });
    protocol.handleMessage({ type: 'result', subtype: 'success' });
    await answer(51_000, 200_000);
    expect(state.context).toEqual({ usedTokens: 51_000, windowTokens: 200_000 });
  });

  it('次の応答より後に届いた、ターンの終わりの返事で、古い値に戻さない', async () => {
    const { state, asked, answer, reply, protocol } = setup();
    reply(20_000);
    await answer(20_000, 200_000);
    protocol.handleMessage({ type: 'result', subtype: 'success' });
    const late = asked().at(-1);
    reply(60_000);
    await answer(21_000, 200_000, late);
    expect(state.context).toEqual({ usedTokens: 60_000, windowTokens: 200_000 });
  });

  it('サブエージェントの応答と、使用量が 0 の応答は数えない', async () => {
    const { state, asked, answer, reply } = setup();
    reply(90_000, 'toolu_1');
    expect(asked()).toHaveLength(0);
    reply(20_000);
    await answer(20_000, 200_000);
    reply(90_000, 'toolu_1');
    reply(0);
    expect(state.context).toEqual({ usedTokens: 20_000, windowTokens: 200_000 });
  });

  it.each([
    ['/clear', { type: 'conversation_reset' }],
    ['compact', { type: 'system', subtype: 'compact_boundary' }],
    ['モデルの変更', { type: 'control_response', response: { subtype: 'success', request_id: 'set-model-1', response: {} } }],
  ])('%s の後に古い値を残さず、その前に尋ねた応答も捨てる', async (_name, event) => {
    const { state, asked, answer, reply, protocol } = setup();
    reply(20_000);
    await answer(20_000, 200_000);
    protocol.handleMessage({ type: 'result', subtype: 'success' });
    const before = asked().at(-1);
    protocol.handleMessage(event);
    expect(state.context).toBeNull();
    await answer(21_000, 200_000, before);
    expect(state.context).toBeNull();
  });

  it('再開したセッションでは、最初のメッセージの前に尋ねる', async () => {
    const { asked, answer, state, protocol } = setup({ resume: 's' });
    await protocol.start();
    await settle();
    expect(asked()).toHaveLength(1);
    await answer(70_000, 200_000);
    expect(state.context?.usedTokens).toBe(70_000);
  });

  it('応えない古い版では何も出さず、応答のたびには尋ね直さない', async () => {
    const { asked, reply, state, items, protocol } = setup();
    reply(20_000);
    protocol.handleMessage({ type: 'control_response', response: { subtype: 'error', request_id: asked()[0].request_id, error: 'unknown' } });
    await settle();
    reply(21_000);
    expect(asked()).toHaveLength(1);
    expect(state.context).toBeNull();
    expect(items.filter((item) => item.kind === 'note')).toEqual([]);
  });

  it('setContextUsage を持たないアプリでは尋ねない', async () => {
    const { host, written } = createHost();
    delete host.setContextUsage;
    const protocol = createClaudeProtocol(host, { ...options, resume: 's' });
    await protocol.start();
    protocol.handleMessage({ type: 'result', subtype: 'success' });
    expect(written.map((m) => m.request?.subtype)).toEqual(['initialize']);
  });

  it('利用枠を、丸めない値とリセット時刻で渡す', () => {
    const { state, protocol } = setup();
    protocol.handleMessage({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.254, resetsAt: 100 }, seven_day: { utilization: 0.5 } } } });
    expect(state.limits).toEqual([
      { label: '5h', usedPercent: 25.4, resetsAt: 100, durationMinutes: 300 },
      { label: '7d', usedPercent: 50, resetsAt: null, durationMinutes: 10080 },
    ]);
    expect(state.usage).toBe('5h 25% · 7d 50%');
  });
});

describe('Codex', () => {
  const usage = (last: number, modelContextWindow: number | null, threadId = 't') => ({
    method: 'thread/tokenUsage/updated',
    params: { threadId, tokenUsage: { total: { totalTokens: 900_000 }, last: { totalTokens: last }, modelContextWindow } },
  });

  it('累計ではなく最後の応答の大きさを渡し、上限が無ければ出さない', () => {
    const { host, state } = createHost();
    const protocol = createCodexProtocol(host, options);
    protocol.handleMessage(usage(25_840, 258_400));
    expect(state.context).toEqual({ usedTokens: 25_840, windowTokens: 258_400 });
    protocol.handleMessage(usage(25_840, null));
    expect(state.context).toBeNull();
  });

  it('別のスレッド (サブエージェント) の使用量は混ぜない', async () => {
    const { host, state, written } = createHost();
    const protocol = createCodexProtocol(host, options);
    protocol.start();
    protocol.handleMessage({ id: written[0].id, result: {} });
    await settle();
    protocol.handleMessage({ id: written.at(-1).id, result: { thread: { id: 'mine' } } });
    protocol.handleMessage(usage(1000, 10_000, 'mine'));
    protocol.handleMessage(usage(9000, 10_000, 'other'));
    expect(state.context?.usedTokens).toBe(1000);
  });

  it('利用枠の長さとリセット時刻を渡す', () => {
    const { host, state } = createHost();
    createCodexProtocol(host, options).handleMessage({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 7, windowDurationMins: 10080, resetsAt: 1799371014 }, secondary: null } } });
    expect(state.limits).toEqual([{ label: '7d', usedPercent: 7, resetsAt: 1799371014, durationMinutes: 10080 }]);
    expect(state.usage).toBe('7d 7%');
  });

  it('使用率の無い枠を 0% にしない', () => {
    const { host, state } = createHost();
    createCodexProtocol(host, options).handleMessage({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { windowDurationMins: 300 } } } });
    expect(state.limits).toEqual([]);
  });
});

describe('ACP (OpenCode)', () => {
  async function setup(withContext = true) {
    const context = createHost();
    if (!withContext) delete context.host.setContextUsage;
    const protocol = createAcpProtocol(context.host, options, { agentName: 'OpenCode' });
    protocol.start({ cwd: '/repo' });
    await settle();
    protocol.handleMessage({ id: 1, result: {} });
    await settle();
    protocol.handleMessage({ id: 2, result: { sessionId: 's', configOptions: [{ id: 'model', currentValue: 'a' }] } });
    await settle();
    const update = (value: object) => protocol.handleMessage({ method: 'session/update', params: { sessionId: 's', update: value } });
    update({ sessionUpdate: 'usage_update', used: 28_741, size: 200_000, cost: { amount: 0.5, currency: 'USD' } });
    return { ...context, update };
  }

  it('使用量と上限を渡し、モデルが変わったら古い値を消す', async () => {
    const { state, update } = await setup();
    expect(state.context).toEqual({ usedTokens: 28_741, windowTokens: 200_000 });
    expect(state.usage).toBe('$0.50');
    update({ sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', currentValue: 'b' }] });
    expect(state.context).toBeNull();
  });

  it('setContextUsage を持たないアプリでは、今までの文字列のまま', async () => {
    expect((await setup(false)).state.usage).toBe('context 14% · $0.50');
  });
});
