import { describe, expect, it } from 'vitest';
import { createClaudeProtocol } from './claude.ts';
import type { ChatHost, Item } from './types.ts';

function createHost() {
  const items: Item[] = [];
  const written: any[] = [];
  const state = { busy: false, ready: false };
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
    setReady: (value) => void (state.ready = value),
    setSession: () => {},
    setUsage: () => {},
    setWorkingDirectory: () => {},
    setCommands: () => {},
    setModels: () => {},
    clear: () => void items.splice(0),
    restart: () => {},
    interruptFailed: () => {},
  };
  return { host, items, written, state };
}

const persistentOptions = { resume: null, readClaudeSessions: async () => '', persistent: true };
const canUseTool = (id: string, toolName = 'Bash', input: Record<string, unknown> = { command: 'ls' }) => ({
  type: 'control_request',
  request_id: id,
  request: { subtype: 'can_use_tool', tool_name: toolName, input },
});
const sent = (id: string, response: unknown) => ({
  type: 'beckwell_sent',
  payload: { type: 'control_response', response: { subtype: 'success', request_id: id, response } },
});

describe('永続セッションの再生 (Claude)', () => {
  it('marks permission requests answered on an earlier connection and leaves the rest waiting', async () => {
    // Arrange
    const { host, items } = createHost();
    const protocol = createClaudeProtocol(host, persistentOptions);

    // Act
    protocol.handleMessage(sent('r1', { behavior: 'allow', updatedInput: { command: 'ls' } }));
    protocol.handleMessage(sent('r2', { behavior: 'deny', message: 'no' }));
    protocol.handleMessage(canUseTool('r1'));
    protocol.handleMessage(canUseTool('r2'));
    protocol.handleMessage(canUseTool('r3'));
    protocol.handleMessage({ type: 'beckwell_live' });

    // Assert
    const decisions = items.filter((item) => item.kind === 'permission').map((item) => item.kind === 'permission' && [item.requestId, item.decision]);
    expect(decisions).toEqual([
      ['r1', 'allow'],
      ['r2', 'deny'],
      ['r3', null],
    ]);
  });

  it('restores the answers of a question answered on an earlier connection', async () => {
    // Arrange
    const { host, items } = createHost();
    const protocol = createClaudeProtocol(host, persistentOptions);
    const input = { questions: [{ question: 'Which?', header: 'Pick', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false }] };

    // Act
    protocol.handleMessage(sent('q1', { behavior: 'allow', updatedInput: { ...input, answers: { 'Which?': 'B' } } }));
    protocol.handleMessage(canUseTool('q1', 'AskUserQuestion', input));

    // Assert
    const question = items.find((item) => item.kind === 'question');
    expect(question?.kind === 'question' && [question.decision, question.answers]).toEqual(['answered', { 'Which?': 'B' }]);
  });

  it('does not answer again an unsupported request that was answered with an error before', async () => {
    // Arrange
    const { host, written } = createHost();
    const protocol = createClaudeProtocol(host, persistentOptions);
    protocol.handleMessage({ type: 'beckwell_sent', payload: { type: 'control_response', response: { subtype: 'error', request_id: 'u1', error: 'x' } } });

    // Act
    protocol.handleMessage({ type: 'control_request', request_id: 'u1', request: { subtype: 'mcp_message' } });
    protocol.handleMessage({ type: 'control_request', request_id: 'u2', request: { subtype: 'mcp_message' } });

    // Assert: 新しい要求だけにエラーを返す
    expect(written.map((payload) => payload.response?.request_id)).toEqual(['u2']);
  });

  it('shows replayed user messages, keeps busy for an unfinished turn, and becomes ready after the replay', async () => {
    // Arrange
    const { host, items, state } = createHost();
    const protocol = createClaudeProtocol(host, persistentOptions);
    const starting = protocol.start();

    // Act: 終わったターンと、応答中のターン
    protocol.handleMessage({ type: 'user', message: { role: 'user', content: 'first' } });
    protocol.handleMessage({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } });
    protocol.handleMessage({ type: 'result', subtype: 'success', num_turns: 1 });
    protocol.handleMessage({ type: 'user', message: { role: 'user', content: 'second' } });
    await Promise.resolve();
    const readyBeforeLive = state.ready;
    protocol.handleMessage({ type: 'beckwell_live' });
    await starting;
    // 繋いだ後に送ったメッセージは ChatTab が並べるので、返ってきた写しは並べない
    await protocol.send('third');
    protocol.handleMessage({ type: 'user', message: { role: 'user', content: 'third' } });

    // Assert
    expect(items.filter((item) => item.kind === 'user').map((item) => item.kind === 'user' && item.text)).toEqual(['first', 'second']);
    expect(state.busy).toBe(true);
    expect(readyBeforeLive).toBe(false);
    expect(state.ready).toBe(true);
  });

  it('shows a late copy of a message that was not sent on this connection, but not copies of its own messages', async () => {
    // Arrange
    const { host, items, state } = createHost();
    const protocol = createClaudeProtocol(host, persistentOptions);
    protocol.handleMessage({ type: 'beckwell_live' });
    await protocol.send('mine');
    state.busy = false;

    // Act: 切れる直前に前の接続で送ったメッセージの写しが、再生の後に届く。続いて自分の送ったものの写し
    protocol.handleMessage({ type: 'user', message: { role: 'user', content: 'sent before the disconnect' } });
    const busyAfterLate = state.busy;
    protocol.handleMessage({ type: 'user', message: { role: 'user', content: 'mine' } });

    // Assert
    expect(items.filter((item) => item.kind === 'user').map((item) => item.kind === 'user' && item.text)).toEqual(['sent before the disconnect']);
    expect(busyAfterLate).toBe(true);
  });

  it('does not wait for copies of earlier messages once a later one comes back', async () => {
    // Arrange: 写しを返さないメッセージ (/clear など) の後に、普通のメッセージを送る
    const { host, items } = createHost();
    const protocol = createClaudeProtocol(host, persistentOptions);
    protocol.handleMessage({ type: 'beckwell_live' });
    await protocol.send('/clear');
    await protocol.send('next');

    // Act
    protocol.handleMessage({ type: 'user', message: { role: 'user', content: 'next' } });
    protocol.handleMessage({ type: 'user', message: { role: 'user', content: '/clear' } });

    // Assert: 遅れて届いた /clear の写しは、もう待っていないので並べる
    expect(items.filter((item) => item.kind === 'user').map((item) => item.kind === 'user' && item.text)).toEqual(['/clear']);
  });

  it('stays busy for a message sent after reconnecting when a late result of an earlier message arrives', async () => {
    // Arrange: 切れる直前に送ったメッセージの処理が、繋ぎ直した後に始まる
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, persistentOptions);
    protocol.handleMessage({ type: 'beckwell_live' });
    state.busy = true;
    await protocol.send('new');

    // Act: 前の写し → 前の result → 新しい写し
    protocol.handleMessage({ type: 'user', message: { role: 'user', content: 'old' } });
    protocol.handleMessage({ type: 'result', subtype: 'success', num_turns: 1 });
    const busyAfterOldResult = state.busy;
    protocol.handleMessage({ type: 'user', message: { role: 'user', content: 'new' } });
    protocol.handleMessage({ type: 'result', subtype: 'success', num_turns: 1 });

    // Assert
    expect(busyAfterOldResult).toBe(true);
    expect(state.busy).toBe(false);
  });

  it('is not left busy by a slash command, which returns a result but no copy', async () => {
    // Arrange
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, persistentOptions);
    protocol.handleMessage({ type: 'beckwell_live' });
    state.busy = true;

    // Act
    await protocol.send('/context');
    protocol.handleMessage({ type: 'result', subtype: 'success', num_turns: 0 });

    // Assert
    expect(state.busy).toBe(false);
  });

  it('keeps busy for a slash command sent before the disconnect whose result has not arrived', async () => {
    // Arrange
    const { host, items, state } = createHost();
    const protocol = createClaudeProtocol(host, persistentOptions);
    const userLine = (content: string) => ({ type: 'beckwell_sent', payload: { type: 'user', message: { role: 'user', content } } });

    // Act: 終わったターン、写しを返さないスラッシュコマンド (result はまだ)
    protocol.handleMessage(userLine('first'));
    protocol.handleMessage(userLine('/context'));
    protocol.handleMessage({ type: 'user', message: { role: 'user', content: 'first' } });
    protocol.handleMessage({ type: 'result', subtype: 'success', num_turns: 1 });
    protocol.handleMessage({ type: 'beckwell_live' });
    const busyAfterReplay = state.busy;
    protocol.handleMessage({ type: 'result', subtype: 'success', num_turns: 0 });

    // Assert
    expect(items.filter((item) => item.kind === 'user').map((item) => item.kind === 'user' && item.text)).toEqual(['first']);
    expect(busyAfterReplay).toBe(true);
    expect(state.busy).toBe(false);
  });

  it('does not count twice a late copy of a message that the replay already counted', async () => {
    // Arrange: 前の接続で送ったメッセージの写しが、再生の後に届く
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, persistentOptions);
    protocol.handleMessage({ type: 'beckwell_sent', payload: { type: 'user', message: { role: 'user', content: 'old' } } });
    protocol.handleMessage({ type: 'beckwell_live' });

    // Act
    protocol.handleMessage({ type: 'user', message: { role: 'user', content: 'old' } });
    protocol.handleMessage({ type: 'result', subtype: 'success', num_turns: 1 });

    // Assert
    expect(state.busy).toBe(false);
  });

  it('does not wait for a replay when the session is not persistent', async () => {
    // Arrange
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, { resume: null, readClaudeSessions: async () => '' });

    // Act
    await protocol.start();

    // Assert
    expect(state.ready).toBe(true);
  });
});

describe('ターンに取り込まれたメッセージ (永続セッション)', () => {
  const user = (content: string) => ({ type: 'user', message: { role: 'user', content } });

  // Claude Code 2.1.358 で確認: 応答中に届いたメッセージは動いているターンに入り、result は 1 回だけ届く
  it('別の端末から届いて今のターンに入ったメッセージで、応答中のまま残らない', async () => {
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, persistentOptions);
    protocol.handleMessage({ type: 'beckwell_live' });
    await protocol.send('mine');
    protocol.handleMessage(user('mine'));
    protocol.handleMessage(user('from the phone'));
    protocol.handleMessage({ type: 'result', subtype: 'success', num_turns: 2 });
    expect(state.busy).toBe(false);
  });

  it('再生でも同じ', () => {
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, persistentOptions);
    for (const content of ['a', 'b']) protocol.handleMessage({ type: 'beckwell_sent', payload: user(content) });
    protocol.handleMessage(user('a'));
    protocol.handleMessage(user('b'));
    protocol.handleMessage({ type: 'result', subtype: 'success', num_turns: 2 });
    protocol.handleMessage({ type: 'beckwell_live' });
    expect(state.busy).toBe(false);
  });

  it('写しがまだ届いていないメッセージは、前のターンの result では終わらない', async () => {
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, persistentOptions);
    protocol.handleMessage({ type: 'beckwell_sent', payload: user('before') });
    protocol.handleMessage(user('before'));
    protocol.handleMessage({ type: 'beckwell_live' });
    await protocol.send('mine');
    protocol.handleMessage({ type: 'result', subtype: 'success', num_turns: 1 });
    expect(state.busy).toBe(true);
  });

  it('写しを返さなかったスラッシュコマンドが残っていても、応答中のまま残らない', async () => {
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, persistentOptions);
    const result = { type: 'result', subtype: 'success', num_turns: 1 };
    protocol.handleMessage({ type: 'beckwell_sent', payload: user('/clear') });
    protocol.handleMessage(result);
    protocol.handleMessage({ type: 'beckwell_live' });
    await protocol.send('/compact');
    protocol.handleMessage(result);
    protocol.handleMessage(user('from the phone'));
    protocol.handleMessage(user('from the phone too'));
    protocol.handleMessage(result);
    expect(state.busy).toBe(false);
  });

  it('再生の中で、写しを返さないコマンドの後のメッセージがまとめて答えられていても、応答中のまま残らない', () => {
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, persistentOptions);
    for (const content of ['/clear', 'a', 'b']) protocol.handleMessage({ type: 'beckwell_sent', payload: user(content) });
    protocol.handleMessage({ type: 'result', subtype: 'success', num_turns: 1 });
    protocol.handleMessage(user('a'));
    protocol.handleMessage(user('b'));
    protocol.handleMessage({ type: 'result', subtype: 'success', num_turns: 2 });
    protocol.handleMessage({ type: 'beckwell_live' });
    expect(state.busy).toBe(false);
  });

  it('Claude が自分で始めたターンの result の後に写しが届いたら、応答中に戻す', async () => {
    const { host, items, state } = createHost();
    const protocol = createClaudeProtocol(host, persistentOptions);
    protocol.handleMessage({ type: 'beckwell_live' });
    await protocol.send('mine');
    protocol.handleMessage({ type: 'result', subtype: 'success', num_turns: 1 });
    protocol.handleMessage(user('mine'));
    expect(state.busy).toBe(true);
    expect(items.filter((item) => item.kind === 'user')).toEqual([]);
    protocol.handleMessage({ type: 'result', subtype: 'success', num_turns: 1 });
    expect(state.busy).toBe(false);
  });
});
