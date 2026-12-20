import { describe, expect, it } from 'vitest';
import { createClaudeProtocol } from './claude.ts';
import type { BackgroundTask, ChatHost, Item, ProtocolOptions } from './types.ts';

function createHost() {
  const items: Item[] = [];
  const state = { tasks: null as BackgroundTask[] | null };
  const host: ChatHost = {
    items,
    push: (item) => void items.push(item),
    note: (text, level = 'info') => void items.push({ kind: 'note', text, level }),
    scrollToBottom: () => {},
    write: async () => true,
    setBusy: () => {},
    setReady: () => {},
    setSession: () => {},
    setUsage: () => {},
    setWorkingDirectory: () => {},
    setCommands: () => {},
    setModels: () => {},
    clear: () => void items.splice(0),
    restart: () => {},
    interruptFailed: () => {},
    setBackgroundTasks: (tasks) => void (state.tasks = tasks),
  };
  return { host, state };
}

const options: ProtocolOptions = { resume: null, readClaudeSessions: async () => '' };
const shell = { task_id: 'b1', task_type: 'local_bash', description: 'Sleep 8 seconds', start_time: 1000 };
const agent = { task_id: 'a1', task_type: 'local_agent', subagent_type: 'general-purpose', description: 'Reply with hi', start_time: 2000 };

describe('Claude のバックグラウンドのタスク', () => {
  it('background_tasks_changed の一覧で丸ごと置き換える', () => {
    // Arrange
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, options);
    protocol.handleMessage({ type: 'system', subtype: 'background_tasks_changed', tasks: [agent, shell] });

    // Act
    protocol.handleMessage({ type: 'system', subtype: 'background_tasks_changed', tasks: [shell] });

    // Assert
    expect(state.tasks).toEqual([{ id: 'b1', type: 'local_bash', description: 'Sleep 8 seconds', startedAt: 1000 }]);
  });

  it('空の一覧が届いたら、動いているタスクは無い', () => {
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, options);
    protocol.handleMessage({ type: 'system', subtype: 'background_tasks_changed', tasks: [shell] });

    protocol.handleMessage({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });

    expect(state.tasks).toEqual([]);
  });

  it('一覧を送らない版では、task_started で足して task_notification で引く', () => {
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, options);

    protocol.handleMessage({ type: 'system', subtype: 'task_started', is_backgrounded: true, ...shell, start_time: undefined });
    expect(state.tasks).toMatchObject([{ id: 'b1', type: 'local_bash', description: 'Sleep 8 seconds' }]);
    expect(state.tasks?.[0].startedAt).toEqual(expect.any(Number));

    protocol.handleMessage({ type: 'system', subtype: 'task_notification', task_id: 'b1', status: 'completed' });
    expect(state.tasks).toEqual([]);
  });

  it('task_updated で終わった状態になったら引く (まだ動いている間の更新では引かない)', () => {
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, options);
    protocol.handleMessage({ type: 'system', subtype: 'background_tasks_changed', tasks: [shell] });

    protocol.handleMessage({ type: 'system', subtype: 'task_updated', task_id: 'b1', patch: { status: 'running' } });
    expect(state.tasks).toHaveLength(1);

    protocol.handleMessage({ type: 'system', subtype: 'task_updated', task_id: 'b1', patch: { status: 'failed', end_time: 3000 } });
    expect(state.tasks).toEqual([]);
  });

  it('フォアグラウンドのタスクの task_started は数えない', () => {
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, options);

    protocol.handleMessage({ type: 'system', subtype: 'task_started', is_backgrounded: false, ...agent });

    expect(state.tasks).toBeNull();
  });

  it('一覧で先に届いたタスクの task_started は、一覧の開始時刻を残す', () => {
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, options);
    protocol.handleMessage({ type: 'system', subtype: 'background_tasks_changed', tasks: [shell] });

    protocol.handleMessage({ type: 'system', subtype: 'task_started', is_backgrounded: true, task_id: 'b1', task_type: 'local_bash', description: 'Sleep 8 seconds' });

    expect(state.tasks).toEqual([{ id: 'b1', type: 'local_bash', description: 'Sleep 8 seconds', startedAt: 1000 }]);
  });

  it('task_id の無い項目は捨てる', () => {
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, options);

    protocol.handleMessage({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ description: 'broken' }, shell, null] });

    expect(state.tasks?.map((t) => t.id)).toEqual(['b1']);
  });

  it('永続セッションの再生で届いた task_started は、開始時刻を分からないものにする', () => {
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, { ...options, persistent: true });

    protocol.handleMessage({ type: 'system', subtype: 'task_started', is_backgrounded: true, task_id: 'b1', task_type: 'local_bash', description: 'old' });
    protocol.handleMessage({ type: 'beckwell_live' });
    protocol.handleMessage({ type: 'system', subtype: 'task_started', is_backgrounded: true, task_id: 'b2', task_type: 'local_bash', description: 'new' });

    expect(state.tasks?.map((t) => t.startedAt)).toEqual([null, expect.any(Number)]);
  });

  it('永続セッションの再生の間は知らせず、再生の終わりで最後の一覧を知らせる', () => {
    // Arrange: 再生の途中で切れた時に、途中の一覧 (終わった a1 が動いている) を知らせないこと
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, { ...options, persistent: true });
    protocol.handleMessage({ type: 'system', subtype: 'background_tasks_changed', tasks: [agent] });
    protocol.handleMessage({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    protocol.handleMessage({ type: 'system', subtype: 'background_tasks_changed', tasks: [shell] });
    expect(state.tasks).toBeNull();

    // Act
    protocol.handleMessage({ type: 'beckwell_live' });

    // Assert
    expect(state.tasks?.map((t) => t.id)).toEqual(['b1']);
  });
});
