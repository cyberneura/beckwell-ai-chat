import { describe, expect, it } from 'vitest';
import { createCodexProtocol } from './codex.ts';
import type { ChatHost, Item, ProtocolOptions } from './types.ts';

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

function options(extra: Partial<ProtocolOptions> = {}): ProtocolOptions {
  return { resume: null, readClaudeSessions: async () => '', ...extra };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function initialize(protocol: ReturnType<typeof createCodexProtocol>, written: any[]) {
  protocol.start();
  await settle();
  protocol.handleMessage({ id: written[0].id, result: {} });
  await settle();
  return written[written.length - 1];
}

describe('createCodexProtocol の起動のオプション', () => {
  it('clientInfo が無ければ Beckwell と名乗る', async () => {
    const { host, written } = createHost();
    createCodexProtocol(host, options()).start();
    await settle();
    expect(written[0].params.clientInfo).toEqual({ name: 'beckwell', title: 'Beckwell', version: '0' });
  });

  it('clientInfo を渡すと、その名前で名乗る', async () => {
    const { host, written } = createHost();
    const clientInfo = { name: 'astragal', title: 'Astragal', version: '1.2.3' };
    createCodexProtocol(host, options({ clientInfo })).start();
    await settle();
    expect(written[0].params.clientInfo).toEqual(clientInfo);
  });

  it('threadParams を thread/start に渡す', async () => {
    const { host, written } = createHost();
    const protocol = createCodexProtocol(host, options({ threadParams: { sandbox: 'read-only', model: 'gpt-5' } }));
    const request = await initialize(protocol, written);
    expect(request.method).toBe('thread/start');
    expect(request.params).toEqual({ sandbox: 'read-only', model: 'gpt-5' });
  });

  it('続きから始める時は、threadParams に threadId を足して thread/resume に渡す', async () => {
    const { host, written } = createHost();
    const protocol = createCodexProtocol(host, options({ resume: 'thread-old', threadParams: { sandbox: 'read-only', threadId: 'ignored' } }));
    const request = await initialize(protocol, written);
    expect(request.method).toBe('thread/resume');
    expect(request.params).toEqual({ sandbox: 'read-only', threadId: 'thread-old' });
  });
});

describe('requireNoMcpTools', () => {
  it('ツールを持つ MCP サーバーが残っていれば、スレッドを始めずに理由を出す', async () => {
    const { host, items, ready, written } = createHost();
    const protocol = createCodexProtocol(host, options({ requireNoMcpTools: true, mcpToolsRemainMessage: (servers) => `remain: ${servers.join('/')}` }));
    const request = await initialize(protocol, written);
    expect(request.method).toBe('mcpServerStatus/list');

    protocol.handleMessage({ id: request.id, result: { data: [{ name: 'fs', tools: { read: {} } }, { name: 'empty', tools: {} }] } });
    await settle();

    expect(written.some((payload) => payload.method === 'thread/start')).toBe(false);
    expect(items).toContainEqual({ kind: 'note', text: 'Failed to start the Codex thread: remain: fs', level: 'error' });
    expect(ready).not.toContain(true);
  });

  it('スレッドを始められなかった時は、startFailed でアプリに知らせる (ready にはならない)', async () => {
    // Arrange
    let failed = 0;
    const mcp = createHost();
    mcp.host.startFailed = () => void failed++;
    const thread = createHost();
    thread.host.startFailed = () => void failed++;

    // Act: MCP のツールが残っている場合と、thread/start がエラーを返した場合
    const first = createCodexProtocol(mcp.host, options({ requireNoMcpTools: true }));
    const list = await initialize(first, mcp.written);
    first.handleMessage({ id: list.id, result: { data: [{ name: 'fs', tools: { read: {} } }] } });
    const second = createCodexProtocol(thread.host, options());
    const start = await initialize(second, thread.written);
    second.handleMessage({ id: start.id, error: { message: 'unknown feature' } });
    await settle();

    // Assert
    expect(failed).toBe(2);
    expect(mcp.ready).not.toContain(true);
    expect(thread.ready).not.toContain(true);
    expect(thread.items).toContainEqual({ kind: 'note', text: 'Failed to start the Codex thread: unknown feature', level: 'error' });
  });

  it('続きのページがある時は、全部を確かめられていないので始めない', async () => {
    const { host, written } = createHost();
    const protocol = createCodexProtocol(host, options({ requireNoMcpTools: true }));
    const request = await initialize(protocol, written);
    protocol.handleMessage({ id: request.id, result: { data: [], nextCursor: 'next' } });
    await settle();
    expect(written.some((payload) => payload.method === 'thread/start')).toBe(false);
  });

  it('ツールを持つサーバーが無ければ thread/start を送る', async () => {
    const { host, written } = createHost();
    const protocol = createCodexProtocol(host, options({ requireNoMcpTools: true }));
    const request = await initialize(protocol, written);
    protocol.handleMessage({ id: request.id, result: { data: [{ name: 'empty', tools: {} }] } });
    await settle();
    expect(written[written.length - 1].method).toBe('thread/start');
  });
});

describe('承認の要求', () => {
  async function readyProtocol() {
    const context = createHost();
    const protocol = createCodexProtocol(context.host, options());
    const request = await initialize(protocol, context.written);
    protocol.handleMessage({ id: request.id, result: { thread: { id: 'thread-1' }, cwd: '/work' } });
    await settle();
    return { ...context, protocol };
  }

  it('ネットワークへの接続の承認には、接続先を見せる', async () => {
    const { items, protocol } = await readyProtocol();
    const network = { host: 'example.com', protocol: 'https' };
    protocol.handleMessage({
      id: 7,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'thread-1', itemId: 'cmd-1', command: 'curl https://example.com', cwd: '/work', networkApprovalContext: network },
    });
    const permission = items.find((item) => item.kind === 'permission');
    expect(permission && permission.kind === 'permission' ? permission.input : null).toEqual({ command: 'curl https://example.com', cwd: '/work', network });
  });

  it('相手の側で片付いた承認は、押せないようにする', async () => {
    const { items, protocol } = await readyProtocol();
    protocol.handleMessage({
      id: 8,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'thread-1', itemId: 'cmd-1', command: 'ls', cwd: '/work' },
    });
    protocol.handleMessage({ method: 'serverRequest/resolved', params: { threadId: 'thread-1', requestId: 8 } });
    const permission = items.find((item) => item.kind === 'permission');
    expect(permission && permission.kind === 'permission' ? permission.decision : null).toBe('deny');
  });
});
