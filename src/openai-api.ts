// OpenAI の Responses API (`POST /v1/responses`、stream: true) で話す。API トークンで使う ChatGPT
import { createApiProtocol, createFetchTransport, parseJson, type ApiProtocolOptions, type ApiProvider, type ApiTransport } from './api.ts';
import type { ChatHost, ChatProtocol } from './types.ts';

export const OPENAI_API_BASE_URL = 'https://api.openai.com';

export const openAiProvider: ApiProvider = {
  label: 'OpenAI API',
  buildRequest(messages, options) {
    return {
      path: '/v1/responses',
      body: {
        model: options.model,
        input: messages.map((message) => ({ role: message.role, content: message.text })),
        ...(options.system ? { instructions: options.system } : {}),
        ...(options.maxOutputTokens ? { max_output_tokens: options.maxOutputTokens } : {}),
        stream: true,
        // 会話は毎回全部を送るので、サーバーに保存させない
        store: false,
      },
    };
  },
  handleEvent(_event, data, sink) {
    const event = parseJson(data);
    switch (event?.type) {
      case 'response.output_text.delta':
        sink.text(String(event.delta ?? ''));
        break;
      case 'response.reasoning_summary_text.delta':
        sink.thinking(String(event.delta ?? ''));
        break;
      case 'response.completed': {
        const usage = event.response?.usage;
        sink.usage({ input: usage?.input_tokens, output: usage?.output_tokens });
        break;
      }
      case 'response.incomplete': {
        const usage = event.response?.usage;
        sink.usage({ input: usage?.input_tokens, output: usage?.output_tokens });
        sink.fail(`The response is incomplete (${event.response?.incomplete_details?.reason ?? 'unknown'})`);
        break;
      }
      case 'response.failed':
        sink.fail(String(event.response?.error?.message ?? 'The response failed'));
        break;
      case 'error':
        sink.fail(String(event.message ?? event.error?.message ?? 'Unknown error'));
        break;
    }
  },
};

export function createOpenAiProtocol(host: ChatHost, options: ApiProtocolOptions): ChatProtocol {
  return createApiProtocol(host, options, openAiProvider);
}

/** WebView から直接 api.openai.com に送る口。トークンは WebView に載る。 */
export function createOpenAiFetchTransport(apiKey: string, config: { baseUrl?: string; fetch?: typeof fetch } = {}): ApiTransport {
  return createFetchTransport({
    baseUrl: config.baseUrl ?? OPENAI_API_BASE_URL,
    headers: { authorization: `Bearer ${apiKey}` },
    fetch: config.fetch,
  });
}
