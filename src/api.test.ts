import { describe, expect, it } from 'vitest';
import { createFetchTransport, createSseParser, errorMessage, type ApiRequest, type ApiTransport } from './api.ts';
import { createAnthropicFetchTransport, createAnthropicProtocol } from './anthropic-api.ts';
import { createOpenAiProtocol } from './openai-api.ts';
import type { ChatHost, Item } from './types.ts';

function createHost() {
  const items: Item[] = [];
  const state = { busy: true, ready: false, started: 0 };
  const host: ChatHost = {
    items,
    push: (item) => void items.push(item),
    note: (text, level = 'info') => void items.push({ kind: 'note', text, level }),
    scrollToBottom: () => {},
    write: async () => true,
    setBusy: (busy) => void (state.busy = busy),
    turnStarted: () => void state.started++,
    setReady: (ready) => void (state.ready = ready),
    setSession: () => {},
    setUsage: () => {},
    setWorkingDirectory: () => {},
    setCommands: () => {},
    setModels: () => {},
    clear: () => void items.splice(0),
    restart: () => {},
    interruptFailed: () => {},
  };
  return { host, items, state };
}

// 応答の本文をテストから流せる口
function createTransport() {
  const requests: ApiRequest[] = [];
  let push: (text: string) => void = () => {};
  let finish: (error?: Error) => void = () => {};
  let aborted = false;
  const transport: ApiTransport = {
    post(request, onChunk, signal) {
      requests.push(structuredClone(request));
      push = onChunk;
      return new Promise((resolve, reject) => {
        finish = (error) => (error ? reject(error) : resolve());
        signal.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted'));
        });
      });
    },
  };
  return { transport, requests, chunk: (text: string) => push(text), finish: (error?: Error) => finish(error), aborted: () => aborted };
}

const sse = (data: unknown, event?: string) => `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`;

describe('createSseParser', () => {
  it('断片の境目がどこにあっても、イベントごとに渡す', () => {
    const events: [string | null, string][] = [];
    const parser = createSseParser((event, data) => events.push([event, data]));
    const body = 'event: a\r\ndata: 1\r\n\r\n: comment\ndata: 2\ndata: 3\n\ndata:4';
    for (const char of body) parser.feed(char);
    parser.end();
    expect(events).toEqual([['a', '1'], [null, '2\n3'], [null, '4']]);
  });
});

describe('errorMessage', () => {
  it('JSON のエラーは message を出す', () => {
    expect(errorMessage(401, '{"error":{"message":"invalid x-api-key"}}')).toBe('HTTP 401: invalid x-api-key');
  });

  it('JSON でなければ本文を出す', () => {
    expect(errorMessage(502, 'Bad Gateway\n')).toBe('HTTP 502: Bad Gateway');
    expect(errorMessage(500, '')).toBe('HTTP 500');
  });
});

describe('createOpenAiProtocol', () => {
  it('答えを流して並べ、終わったら履歴に入れて次の要求で送る', async () => {
    const { host, items, state } = createHost();
    const api = createTransport();
    const protocol = createOpenAiProtocol(host, { transport: api.transport, model: 'gpt-5', system: 'be brief' });
    protocol.start();
    expect(state.ready).toBe(true);

    const sending = protocol.send('hello');
    api.chunk(sse({ type: 'response.output_text.delta', delta: 'Hi' }));
    api.chunk(sse({ type: 'response.output_text.delta', delta: ' there' }));
    expect(items).toEqual([{ kind: 'text', id: 'api-text-1', text: 'Hi there', streaming: true }]);
    api.chunk(sse({ type: 'response.completed', response: { usage: { input_tokens: 5, output_tokens: 2 } } }));
    api.finish();
    await sending;

    expect(items[0]).toMatchObject({ kind: 'text', streaming: false });
    expect(items[1]).toMatchObject({ kind: 'result', finalText: 'Hi there' });
    expect((items[1] as { summary: string }).summary).toMatch(/^success · [\d.]+s · 7 tokens$/);
    expect(state).toMatchObject({ busy: false, started: 1 });
    expect(api.requests[0]).toEqual({
      path: '/v1/responses',
      body: { model: 'gpt-5', input: [{ role: 'user', content: 'hello' }], instructions: 'be brief', stream: true, store: false },
    });

    const next = protocol.send('again');
    api.finish();
    await next;
    expect((api.requests[1].body as any).input).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'Hi there' },
      { role: 'user', content: 'again' },
    ]);
  });

  it('失敗したターンは、利用者のメッセージごと履歴から外して理由を出す', async () => {
    const { host, items, state } = createHost();
    const api = createTransport();
    const protocol = createOpenAiProtocol(host, { transport: api.transport, model: 'gpt-5' });
    protocol.start();

    const sending = protocol.send('hello');
    api.finish(new Error('HTTP 401: bad key'));
    await sending;
    expect(items.at(-1)).toEqual({ kind: 'note', text: 'HTTP 401: bad key', level: 'error' });
    expect(state).toMatchObject({ busy: false, started: 0 });

    const next = protocol.send('again');
    api.finish();
    await next;
    expect((api.requests[1].body as any).input).toEqual([{ role: 'user', content: 'again' }]);
  });

  it('ストリームの中の失敗も、ターンの失敗にする', async () => {
    const { host, items } = createHost();
    const api = createTransport();
    const protocol = createOpenAiProtocol(host, { transport: api.transport, model: 'gpt-5' });
    const sending = protocol.send('hello');
    api.chunk(sse({ type: 'response.failed', response: { error: { message: 'overloaded' } } }));
    api.finish();
    await sending;
    expect(items.at(-2)).toMatchObject({ kind: 'result', finalText: undefined });
    expect(items.at(-1)).toEqual({ kind: 'note', text: 'overloaded', level: 'error' });
  });

  it('中止すると通信を止め、途中までの答えを履歴に残す', async () => {
    const { host, items, state } = createHost();
    const api = createTransport();
    const protocol = createOpenAiProtocol(host, { transport: api.transport, model: 'gpt-5' });
    const sending = protocol.send('hello');
    api.chunk(sse({ type: 'response.output_text.delta', delta: 'partial' }));

    expect(await protocol.interrupt()).toBe(true);
    await sending;
    // 止めた後に届いた断片は並べない
    api.chunk(sse({ type: 'response.output_text.delta', delta: 'late' }));

    expect(api.aborted()).toBe(true);
    expect(items[0]).toEqual({ kind: 'text', id: 'api-text-1', text: 'partial', streaming: false });
    expect(items.filter((item) => item.kind === 'result')).toHaveLength(1);
    expect(items.at(-1)).toEqual({ kind: 'note', text: '(interrupted)', level: 'info' });
    expect(state.busy).toBe(false);
    expect(await protocol.interrupt()).toBe(false);

    const next = protocol.send('again');
    api.finish();
    await next;
    expect((api.requests[1].body as any).input.map((message: any) => message.role)).toEqual(['user', 'assistant', 'user']);
  });
});

describe('createAnthropicProtocol', () => {
  it('思考と答えを並べ、使ったトークン数を出す', async () => {
    const { host, items } = createHost();
    const api = createTransport();
    const protocol = createAnthropicProtocol(host, { transport: api.transport, model: 'claude-opus-5-5', system: 'sys' });
    const sending = protocol.send('hello');
    api.chunk(sse({ type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } }, 'message_start'));
    api.chunk(sse({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hmm' } }, 'content_block_delta'));
    api.chunk(sse({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hello' } }, 'content_block_delta'));
    api.chunk(sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } }, 'message_delta'));
    api.chunk('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    api.finish();
    await sending;

    expect(items[0]).toEqual({ kind: 'thinking', id: 'api-thinking-1', text: 'hmm', streaming: false });
    expect(items[1]).toEqual({ kind: 'text', id: 'api-text-1', text: 'Hello', streaming: false });
    expect((items[2] as { summary: string }).summary).toMatch(/ · 13 tokens$/);
    expect(api.requests[0]).toEqual({
      path: '/v1/messages',
      body: { model: 'claude-opus-5-5', max_tokens: 8192, system: 'sys', messages: [{ role: 'user', content: 'hello' }], stream: true },
    });
  });

  it('setModel の後は、そのモデルで送る', async () => {
    const { host } = createHost();
    const api = createTransport();
    const protocol = createAnthropicProtocol(host, { transport: api.transport, model: 'a' });
    await protocol.setModel?.('b');
    const sending = protocol.send('hello');
    api.finish();
    await sending;
    expect((api.requests[0].body as any).model).toBe('b');
  });
});

describe('createFetchTransport', () => {
  it('認証のヘッダーを付けて POST し、本文を断片で渡す', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response('data: 1\n\n');
    }) as unknown as typeof fetch;
    const transport = createAnthropicFetchTransport('secret', { fetch: fakeFetch });
    const chunks: string[] = [];
    await transport.post({ path: '/v1/messages', body: { a: 1 } }, (text) => chunks.push(text), new AbortController().signal);
    expect(calls[0].url).toBe('https://api.anthropic.com/v1/messages');
    expect(calls[0].init.headers).toMatchObject({ 'x-api-key': 'secret', 'anthropic-version': '2023-06-01', 'content-type': 'application/json' });
    expect(calls[0].init.body).toBe('{"a":1}');
    expect(chunks.join('')).toBe('data: 1\n\n');
  });

  it('2xx 以外は、本文の文面で reject する', async () => {
    const fakeFetch = (async () => new Response('{"error":{"message":"nope"}}', { status: 400 })) as unknown as typeof fetch;
    const transport = createFetchTransport({ baseUrl: 'https://example.com/', headers: {}, fetch: fakeFetch });
    await expect(transport.post({ path: '/x', body: {} }, () => {}, new AbortController().signal)).rejects.toThrow('HTTP 400: nope');
  });
});


describe('答えの文章が無いターン', () => {
  it('成功でも、空白だけの答えは履歴に入れない', async () => {
    const { host, items, state } = createHost();
    const api = createTransport();
    const protocol = createAnthropicProtocol(host, { transport: api.transport, model: 'm' });
    const sending = protocol.send('hello');
    api.chunk(sse({ type: 'content_block_delta', delta: { type: 'text_delta', text: '\n' } }));
    api.finish();
    await sending;
    expect(items.at(-1)).toEqual({ kind: 'note', text: '(empty response)', level: 'error' });
    expect(state.started).toBe(0);

    const next = protocol.send('again');
    api.finish();
    await next;
    expect((api.requests[1].body as any).messages).toEqual([{ role: 'user', content: 'again' }]);
  });

  it('空白だけが届いた後に中止したら、利用者のメッセージごと外す', async () => {
    const { host } = createHost();
    const api = createTransport();
    const protocol = createAnthropicProtocol(host, { transport: api.transport, model: 'm' });
    const sending = protocol.send('hello');
    api.chunk(sse({ type: 'content_block_delta', delta: { type: 'text_delta', text: ' ' } }));
    await protocol.interrupt();
    await sending;
    const next = protocol.send('again');
    api.finish();
    await next;
    expect((api.requests[1].body as any).messages).toEqual([{ role: 'user', content: 'again' }]);
  });
});
