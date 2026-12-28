import { describe, expect, it } from 'vitest';
import { createCodexProtocol } from './codex.ts';
import type { ChatHost, Item, ProtocolOptions } from './types.ts';

// 書き込まれた要求を覚えておき、テストから応答を返せるホスト
function createHost() {
  const items: Item[] = [];
  const ready: boolean[] = [];
  const written: any[] = [];
  const host: ChatHost = {
    items,
    push: (item) => void items.push(item),
    note: (text, level = 'info') => void items.push({ kind: 'note', text, level }),
    scrollToBottom: () => {},
    write: async (payload) => {
      written.push(payload);
      return true;
    },
    setBusy: () => {},
    setReady: (value) => void ready.push(value),
    setSession: () => {},
    setUsage: () => {},
    setWorkingDirectory: () => {},
    setCommands: () => {},
    setModels: () => {},
    clear: () => void items.splice(0),
    restart: () => {},
    interruptFailed: () => {},
  };
  return { host, items, ready, written };
}

function options(resume: string | null): ProtocolOptions {
  return { resume, readClaudeSessions: async () => '' };
}

// 書き込みは非同期なので、次の要求が書かれるまで待つ
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// initialize に応答して、スレッドを始める要求 (thread/start か thread/resume) が書かれるところまで進める
async function initialize(protocol: ReturnType<typeof createCodexProtocol>, written: any[]) {
  protocol.start();
  await settle();
  protocol.handleMessage({ id: written[0].id, result: {} });
  await settle();
  return written[written.length - 1];
}

describe('createCodexProtocol の再開', () => {
  it('thread/resume を送り、応答の過去の項目を並べてから ready にする', async () => {
    // Arrange
    const { host, items, ready, written } = createHost();
    const protocol = createCodexProtocol(host, options('thread-old'));

    // Act
    const request = await initialize(protocol, written);
    protocol.handleMessage({
      id: request.id,
      result: {
        cwd: '/work',
        model: 'gpt',
        thread: {
          id: 'thread-old',
          turns: [
            {
              items: [
                { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: '一覧を見せて' }, { type: 'image', url: 'x' }] },
                { type: 'commandExecution', id: 'c1', command: 'ls', cwd: '/work', aggregatedOutput: 'a.txt', exitCode: 0, status: 'completed' },
                { type: 'agentMessage', id: 'a1', text: 'a.txt があります' },
              ],
            },
          ],
        },
      },
    });

    // Assert
    expect(written.map((payload) => payload.method)).toEqual(['initialize', 'initialized', 'thread/resume']);
    expect(request.params).toEqual({ threadId: 'thread-old' });
    expect(ready).toEqual([true]);
    expect(items).toEqual([
      { kind: 'user', text: '一覧を見せて' },
      { kind: 'tool_use', toolUseId: 'c1', name: 'Shell', input: { command: 'ls', cwd: '/work' }, result: 'a.txt\n(exit 0)', isError: false },
      { kind: 'text', id: 'a1', text: 'a.txt があります', streaming: false },
      { kind: 'note', text: 'resumed session thread-old', level: 'info' },
    ]);
  });

  it('過去のターンが多い時は、新しい側の 100 ターンだけを並べる', async () => {
    // Arrange
    const { host, items, written } = createHost();
    const protocol = createCodexProtocol(host, options('thread-old'));
    const turns = Array.from({ length: 103 }, (_, index) => ({
      items: [{ type: 'userMessage', id: `u${index}`, content: [{ type: 'text', text: `入力 ${index}` }] }],
    }));

    // Act
    const request = await initialize(protocol, written);
    protocol.handleMessage({ id: request.id, result: { cwd: '/work', thread: { id: 'thread-old', turns } } });

    // Assert
    expect(items.length).toBe(102);
    expect(items[0]).toEqual({ kind: 'note', text: '(3 earlier turns are not shown)', level: 'info' });
    expect(items[1]).toEqual({ kind: 'user', text: '入力 3' });
    expect(items[100]).toEqual({ kind: 'user', text: '入力 102' });
  });

  it('fullHistory なら、過去のターンが多くても全部並べる', async () => {
    // Arrange
    const { host, items, written } = createHost();
    const protocol = createCodexProtocol(host, { ...options('thread-old'), fullHistory: true });
    const turns = Array.from({ length: 103 }, (_, index) => ({
      items: [{ type: 'userMessage', id: `u${index}`, content: [{ type: 'text', text: `入力 ${index}` }] }],
    }));

    // Act
    const request = await initialize(protocol, written);
    protocol.handleMessage({ id: request.id, result: { cwd: '/work', thread: { id: 'thread-old', turns } } });

    // Assert
    expect(items.length).toBe(104);
    expect(items[0]).toEqual({ kind: 'user', text: '入力 0' });
    expect(items[102]).toEqual({ kind: 'user', text: '入力 102' });
  });

  it('新しく始める時は thread/start を送り、一覧は同じディレクトリの他のスレッドだけにする', async () => {
    // Arrange
    const { host, items, written } = createHost();
    const protocol = createCodexProtocol(host, options(null));
    const request = await initialize(protocol, written);
    protocol.handleMessage({ id: request.id, result: { cwd: '/work', thread: { id: 'thread-new', turns: [] } } });

    // Act
    const listing = protocol.listSessions();
    await settle();
    const listRequest = written[written.length - 1];
    protocol.handleMessage({
      id: listRequest.id,
      result: {
        data: [
          { id: 'thread-new', preview: '', updatedAt: 30 },
          { id: 'thread-a', name: '名前', preview: '最初の入力', updatedAt: 20 },
          { id: 'thread-b', name: null, preview: ' 最初の入力 ', updatedAt: 10 },
        ],
      },
    });
    const sessions = await listing;

    // Assert
    expect(request.method).toBe('thread/start');
    expect(items).toEqual([]);
    expect(listRequest.method).toBe('thread/list');
    expect(listRequest.params.cwd).toBe('/work');
    expect(listRequest.params.modelProviders).toEqual([]);
    expect(sessions).toEqual([
      { id: 'thread-a', title: '名前', updatedAt: 20 },
      { id: 'thread-b', title: '最初の入力', updatedAt: 10 },
    ]);
  });

  it('一覧の要求がエラーで返ったら、理由を付けて失敗する', async () => {
    // Arrange
    const { host, written } = createHost();
    const protocol = createCodexProtocol(host, options(null));
    const request = await initialize(protocol, written);
    protocol.handleMessage({ id: request.id, result: { cwd: '/work', thread: { id: 'thread-new', turns: [] } } });

    // Act
    const listing = protocol.listSessions();
    await settle();
    protocol.handleMessage({ id: written[written.length - 1].id, error: { message: 'boom' } });

    // Assert
    await expect(listing).rejects.toThrow('boom');
  });
});
