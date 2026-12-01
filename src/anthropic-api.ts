// Anthropic の Messages API (`POST /v1/messages`、stream: true) で話す。API トークンで使う Claude
import { createApiProtocol, createFetchTransport, parseJson, type ApiProtocolOptions, type ApiProvider, type ApiTransport } from './api.ts';
import type { ChatHost, ChatProtocol } from './types.ts';

export const ANTHROPIC_API_BASE_URL = 'https://api.anthropic.com';
export const ANTHROPIC_VERSION = '2023-06-01';
// Messages API では max_tokens が必須
const DEFAULT_MAX_TOKENS = 8192;

export const anthropicProvider: ApiProvider = {
  label: 'Anthropic API',
  buildRequest(messages, options) {
    return {
      path: '/v1/messages',
      body: {
        model: options.model,
        max_tokens: options.maxOutputTokens ?? DEFAULT_MAX_TOKENS,
        ...(options.system ? { system: options.system } : {}),
        messages: messages.map((message) => ({ role: message.role, content: message.text })),
        stream: true,
      },
    };
  },
  handleEvent(_event, data, sink) {
    const event = parseJson(data);
    switch (event?.type) {
      case 'message_start':
        sink.usage({ input: event.message?.usage?.input_tokens, output: event.message?.usage?.output_tokens });
        break;
      case 'content_block_delta':
        if (event.delta?.type === 'text_delta') sink.text(String(event.delta.text ?? ''));
        else if (event.delta?.type === 'thinking_delta') sink.thinking(String(event.delta.thinking ?? ''));
        break;
      case 'message_delta':
        // output_tokens はそのメッセージの累計
        sink.usage({ output: event.usage?.output_tokens });
        break;
      case 'error':
        sink.fail(String(event.error?.message ?? 'Unknown error'));
        break;
    }
  },
};

export function createAnthropicProtocol(host: ChatHost, options: ApiProtocolOptions): ChatProtocol {
  return createApiProtocol(host, options, anthropicProvider);
}

/**
 * WebView から直接 api.anthropic.com に送る口。トークンは WebView に載る。
 * ブラウザからの要求は `anthropic-dangerous-direct-browser-access` を付けた時だけ CORS で通る。
 */
export function createAnthropicFetchTransport(apiKey: string, config: { baseUrl?: string; fetch?: typeof fetch } = {}): ApiTransport {
  return createFetchTransport({
    baseUrl: config.baseUrl ?? ANTHROPIC_API_BASE_URL,
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': ANTHROPIC_VERSION,
      'anthropic-dangerous-direct-browser-access': 'true',
    },
    fetch: config.fetch,
  });
}
