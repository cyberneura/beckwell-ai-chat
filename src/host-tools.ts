// アプリが用意するツール (ProtocolOptions.hostTools) を、エージェントごとの形に合わせる。
// ツールはアプリの中 (画面の側) で実行する。別のプロセスもソケットも要らない:
// - Claude Code: `--mcp-config` に `{"type":"sdk"}` のサーバーを書くと、MCP の JSON-RPC を
//   control_request (subtype: mcp_message) で stdout に流してくる。応答は control_response で返す
// - Codex: thread/start の dynamicTools (experimentalApi) に並べると、`item/tool/call` の要求が届く
import type { HostToolResult, HostTools } from './types.ts';

const MCP_PROTOCOL_VERSION = '2025-06-18';
const JSONRPC_METHOD_NOT_FOUND = -32601;

// Claude Code の起動の引数 `--mcp-config` に渡す JSON。アプリの Rust 側が同じ形を自分で組んでもよい
export function claudeMcpConfig(name: string): string {
  return JSON.stringify({ mcpServers: { [name]: { type: 'sdk', name } } });
}

// ツールを実行する。アプリの側の例外は、エージェントに見えるエラーの結果にする (ターンを止めない)
async function callTool(tools: HostTools, name: unknown, args: unknown): Promise<HostToolResult> {
  if (typeof name !== 'string' || !tools.tools.some((tool) => tool.name === name)) {
    return { content: [{ type: 'text', text: `Unknown tool: ${String(name)}` }], isError: true };
  }
  try {
    const input = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
    return await tools.call(name, input);
  } catch (e) {
    return { content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true };
  }
}

// MCP の JSON-RPC 1 通を処理し、返す応答を作る。通知 (id が無い) には null
export async function handleMcpMessage(tools: HostTools, message: any): Promise<Record<string, unknown> | null> {
  const id = message?.id;
  if (id === undefined || id === null) return null;
  const respond = (result: unknown) => ({ jsonrpc: '2.0', id, result });
  switch (message.method) {
    case 'initialize':
      return respond({
        protocolVersion: typeof message.params?.protocolVersion === 'string' ? message.params.protocolVersion : MCP_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: tools.name, version: tools.version ?? '0' },
        ...(tools.description ? { instructions: tools.description } : {}),
      });
    case 'ping':
      return respond({});
    case 'tools/list':
      return respond({
        tools: tools.tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
      });
    case 'tools/call': {
      const result = await callTool(tools, message.params?.name, message.params?.arguments);
      return respond({
        content: result.content.map((part) =>
          part.type === 'image' ? { type: 'image', data: part.data, mimeType: part.mimeType } : { type: 'text', text: part.text },
        ),
        isError: Boolean(result.isError),
      });
    }
    default:
      return { jsonrpc: '2.0', id, error: { code: JSONRPC_METHOD_NOT_FOUND, message: `Method not found: ${String(message.method)}` } };
  }
}

// Codex の thread/start に渡す dynamicTools。名前空間にまとめる (組み込みのツールと名前が重なると、
// モデルは組み込みの方を呼ぶ。view_image で確認、codex 0.177)
export function codexDynamicTools(tools: HostTools): unknown[] {
  return [
    {
      type: 'namespace',
      name: tools.name,
      description: tools.description,
      tools: tools.tools.map((tool) => ({ type: 'function', name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
    },
  ];
}

// Codex の `item/tool/call` の応答
export async function codexToolCall(tools: HostTools, params: any): Promise<Record<string, unknown>> {
  const result =
    params?.namespace === tools.name
      ? await callTool(tools, params?.tool, params?.arguments)
      : { content: [{ type: 'text' as const, text: `Unknown tool: ${String(params?.namespace)}.${String(params?.tool)}` }], isError: true };
  return {
    contentItems: result.content.map((part) =>
      part.type === 'image' ? { type: 'inputImage', imageUrl: `data:${part.mimeType};base64,${part.data}` } : { type: 'inputText', text: part.text },
    ),
    success: !result.isError,
  };
}
