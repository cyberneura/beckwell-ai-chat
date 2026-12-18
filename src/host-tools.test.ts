import { describe, expect, it } from 'vitest';
import { createClaudeProtocol } from './claude.ts';
import { createCodexProtocol } from './codex.ts';
import { claudeMcpConfig, codexDynamicTools, handleMcpMessage } from './host-tools.ts';
import type { ChatHost, HostTools, Item, ProtocolOptions } from './types.ts';

function createHost() {
  const items: Item[] = [];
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
    setReady: () => {},
    setSession: () => {},
    setUsage: () => {},
    setWorkingDirectory: () => {},
    setCommands: () => {},
    setModels: () => {},
    clear: () => void items.splice(0),
    restart: () => {},
    interruptFailed: () => {},
  };
  return { host, items, written };
}

function createTools(calls: { tool: string; args: Record<string, unknown> }[] = []): HostTools {
  return {
    name: 'editor',
    description: 'Tools of the editor',
    tools: [
      { name: 'add_box', description: 'Add a box', inputSchema: { type: 'object', properties: { x: { type: 'number' } }, required: ['x'] } },
      { name: 'look', description: 'Look at the picture', inputSchema: { type: 'object', properties: {} } },
      { name: 'broken', description: 'Always fails', inputSchema: { type: 'object', properties: {} } },
    ],
    async call(tool, args) {
      calls.push({ tool, args });
      if (tool === 'broken') throw new Error('It broke');
      if (tool === 'look') return { content: [{ type: 'text', text: '2x2' }, { type: 'image', data: 'QUJD', mimeType: 'image/png' }] };
      return { content: [{ type: 'text', text: `added at ${args.x}` }] };
    },
  };
}

const options = (extra: Partial<ProtocolOptions> = {}): ProtocolOptions => ({ resume: null, readClaudeSessions: async () => '', ...extra });
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('handleMcpMessage', () => {
  it('answers initialize with the protocol version the client asked for', async () => {
    // Act
    const reply = await handleMcpMessage(createTools(), { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25' } });

    // Assert
    expect(reply).toEqual({
      jsonrpc: '2.0',
      id: 0,
      result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'editor', version: '0' }, instructions: 'Tools of the editor' },
    });
  });

  it('lists the tools with their schemas', async () => {
    // Act
    const reply: any = await handleMcpMessage(createTools(), { jsonrpc: '2.0', id: 1, method: 'tools/list' });

    // Assert
    expect(reply.result.tools.map((tool: any) => tool.name)).toEqual(['add_box', 'look', 'broken']);
    expect(reply.result.tools[0].inputSchema.required).toEqual(['x']);
  });

  it('runs a tool and returns text and image content', async () => {
    // Arrange
    const calls: { tool: string; args: Record<string, unknown> }[] = [];

    // Act
    const reply: any = await handleMcpMessage(createTools(calls), { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'look', arguments: {} } });

    // Assert
    expect(calls).toEqual([{ tool: 'look', args: {} }]);
    expect(reply.result).toEqual({
      content: [{ type: 'text', text: '2x2' }, { type: 'image', data: 'QUJD', mimeType: 'image/png' }],
      isError: false,
    });
  });

  it('turns a thrown error and an unknown tool into error results the agent can read', async () => {
    // Arrange
    const calls: { tool: string; args: Record<string, unknown> }[] = [];
    const tools = createTools(calls);

    // Act
    const broken: any = await handleMcpMessage(tools, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'broken' } });
    const unknown: any = await handleMcpMessage(tools, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'rm', arguments: {} } });

    // Assert
    expect(broken.result).toEqual({ content: [{ type: 'text', text: 'It broke' }], isError: true });
    expect(unknown.result).toEqual({ content: [{ type: 'text', text: 'Unknown tool: rm' }], isError: true });
    expect(calls.map((call) => call.tool)).toEqual(['broken']);
  });

  it('has no reply for a notification and an error for an unknown method', async () => {
    // Act
    const notification = await handleMcpMessage(createTools(), { jsonrpc: '2.0', method: 'notifications/initialized' });
    const unknown: any = await handleMcpMessage(createTools(), { jsonrpc: '2.0', id: 5, method: 'resources/list' });

    // Assert
    expect(notification).toBeNull();
    expect(unknown.error.code).toBe(-32601);
  });
});

describe('Claude Code with hostTools', () => {
  it('names an sdk server in the --mcp-config value', () => {
    expect(JSON.parse(claudeMcpConfig('editor'))).toEqual({ mcpServers: { editor: { type: 'sdk', name: 'editor' } } });
  });

  it('answers an mcp_message control request with the MCP reply', async () => {
    // Arrange
    const { host, written, items } = createHost();
    const protocol = createClaudeProtocol(host, options({ hostTools: createTools() }));

    // Act
    protocol.handleMessage({
      type: 'control_request',
      request_id: 'req-1',
      request: { subtype: 'mcp_message', server_name: 'editor', message: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'add_box', arguments: { x: 3 } } } },
    });
    await settle();

    // Assert
    expect(written).toEqual([
      {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'req-1',
          response: { mcp_response: { jsonrpc: '2.0', id: 7, result: { content: [{ type: 'text', text: 'added at 3' }], isError: false } } },
        },
      },
    ]);
    expect(items).toEqual([]);
  });

  it('acknowledges a notification, which Claude Code also waits for', async () => {
    // Arrange
    const { host, written } = createHost();
    const protocol = createClaudeProtocol(host, options({ hostTools: createTools() }));

    // Act
    protocol.handleMessage({
      type: 'control_request',
      request_id: 'req-2',
      request: { subtype: 'mcp_message', server_name: 'editor', message: { jsonrpc: '2.0', method: 'notifications/initialized' } },
    });
    await settle();

    // Assert
    expect(written[0].response.subtype).toBe('success');
    expect(written[0].response.request_id).toBe('req-2');
  });

  it('refuses an mcp_message for another server, and any without hostTools', async () => {
    // Arrange
    const withTools = createHost();
    const withoutTools = createHost();
    const message = (server: string) => ({
      type: 'control_request',
      request_id: 'req-3',
      request: { subtype: 'mcp_message', server_name: server, message: { jsonrpc: '2.0', id: 1, method: 'tools/list' } },
    });

    // Act
    createClaudeProtocol(withTools.host, options({ hostTools: createTools() })).handleMessage(message('other'));
    createClaudeProtocol(withoutTools.host, options()).handleMessage(message('editor'));
    await settle();

    // Assert
    expect(withTools.written[0].response.subtype).toBe('error');
    expect(withoutTools.written[0].response.subtype).toBe('error');
  });
});

describe('Codex with hostTools', () => {
  async function startThread(extra: Partial<ProtocolOptions> = {}) {
    const { host, written, items } = createHost();
    const protocol = createCodexProtocol(host, options(extra));
    protocol.start();
    await settle();
    protocol.handleMessage({ id: written[0].id, result: {} });
    await settle();
    return { protocol, written, items };
  }

  it('puts the tools in one namespace', () => {
    // Act
    const [namespace]: any[] = codexDynamicTools(createTools());

    // Assert
    expect(namespace.type).toBe('namespace');
    expect(namespace.name).toBe('editor');
    expect(namespace.tools.map((tool: any) => [tool.type, tool.name])).toEqual([['function', 'add_box'], ['function', 'look'], ['function', 'broken']]);
  });

  it('opts into the experimental API and passes dynamicTools to thread/start', async () => {
    // Act
    const { written } = await startThread({ hostTools: createTools(), threadParams: { sandbox: 'read-only' } });

    // Assert
    expect(written[0].params.capabilities).toEqual({ experimentalApi: true });
    const start = written.at(-1);
    expect(start.method).toBe('thread/start');
    expect(start.params.sandbox).toBe('read-only');
    expect(start.params.dynamicTools[0].name).toBe('editor');
  });

  it('does not pass dynamicTools to thread/resume, and nothing changes without hostTools', async () => {
    // Act
    const resumed = await startThread({ hostTools: createTools(), resume: 'thread-old' });
    const plain = await startThread();

    // Assert
    expect(resumed.written.at(-1).method).toBe('thread/resume');
    expect(resumed.written.at(-1).params).toEqual({ threadId: 'thread-old' });
    expect(plain.written[0].params.capabilities).toBeUndefined();
    expect(plain.written.at(-1).params).toEqual({});
  });

  it('runs item/tool/call and returns content items', async () => {
    // Arrange
    const calls: { tool: string; args: Record<string, unknown> }[] = [];
    const { protocol, written } = await startThread({ hostTools: createTools(calls) });

    // Act
    protocol.handleMessage({ id: 0, method: 'item/tool/call', params: { namespace: 'editor', tool: 'look', arguments: {} } });
    protocol.handleMessage({ id: 1, method: 'item/tool/call', params: { namespace: 'editor', tool: 'broken', arguments: {} } });
    protocol.handleMessage({ id: 2, method: 'item/tool/call', params: { namespace: null, tool: 'look', arguments: {} } });
    await settle();

    // Assert
    const replies = written.filter((line) => line.result?.contentItems);
    expect(replies.find((line) => line.id === 0).result).toEqual({
      contentItems: [{ type: 'inputText', text: '2x2' }, { type: 'inputImage', imageUrl: 'data:image/png;base64,QUJD' }],
      success: true,
    });
    expect(replies.find((line) => line.id === 1).result).toEqual({ contentItems: [{ type: 'inputText', text: 'It broke' }], success: false });
    expect(replies.find((line) => line.id === 2).result.success).toBe(false);
    expect(calls.map((call) => call.tool)).toEqual(['look', 'broken']);
  });

  it('shows a dynamic tool call as a tool item with its text result', async () => {
    // Arrange
    const { protocol, items } = await startThread({ hostTools: createTools() });
    const item = { type: 'dynamicToolCall', id: 'call-1', namespace: 'editor', tool: 'look', arguments: { grid: true } };

    // Act
    protocol.handleMessage({ method: 'item/started', params: { item: { ...item, status: 'inProgress', contentItems: null, success: null } } });
    protocol.handleMessage({
      method: 'item/completed',
      params: { item: { ...item, status: 'completed', success: true, contentItems: [{ type: 'inputText', text: '2x2' }, { type: 'inputImage', imageUrl: 'data:image/png;base64,QUJD' }] } },
    });

    // Assert
    expect(items).toEqual([{ kind: 'tool_use', toolUseId: 'call-1', name: 'editor.look', input: { grid: true }, result: '2x2\n[image]', isError: false }]);
  });

  it('shows nothing for a dynamic tool call when the app offers no tools, as before', async () => {
    // Arrange
    const { protocol, items } = await startThread();
    const item = { type: 'dynamicToolCall', id: 'call-1', namespace: 'other', tool: 'look', arguments: {} };

    // Act
    protocol.handleMessage({ method: 'item/started', params: { item: { ...item, status: 'inProgress', contentItems: null, success: null } } });
    protocol.handleMessage({ method: 'item/completed', params: { item: { ...item, status: 'completed', success: true, contentItems: [] } } });

    // Assert
    expect(items).toEqual([]);
  });
});
