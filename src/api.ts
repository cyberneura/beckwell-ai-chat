// API トークンで使う AI (OpenAI の Responses API、Anthropic の Messages API) に共通する会話の進め方。
// CLI と違い、子プロセスは無く、1 通ごとに HTTP のストリーミング (Server-Sent Events) で答えを受ける。
// ツールの実行・権限確認・質問は無い。画面に出す項目は user / text / thinking / result / note だけ。
// 会話の履歴はこのプロトコルが覚えていて、毎回全部を送る (サーバーに会話を保存させない)。
import { finishInterruptedTurn, type ChatHost, type ChatProtocol } from './types.ts';

/**
 * HTTP の通信の口。アプリが用意する。
 *
 * WebView から直接 fetch する (`createFetchTransport`) か、アプリの Rust 側に中継させるかはアプリが決める。
 * 中継させれば、トークンを WebView に載せずに済み、CORS の制約も受けない。どちらでも、エンジンはトークンを持たない
 * (認証のヘッダーは口の側で付ける)。
 */
export interface ApiTransport {
  /**
   * `path` (例: `/v1/responses`) に `body` を JSON で POST し、応答の本文を届いた順に `onChunk` に渡す。
   * 本文を読み終えたら resolve する。HTTP のエラー (2xx 以外) や通信の失敗は、利用者に見せる文面の Error で reject する。
   * `signal` が中止されたら、読むのをやめて reject する (文面は問わない)。
   */
  post(request: ApiRequest, onChunk: (text: string) => void, signal: AbortSignal): Promise<void>;
}

export type ApiRequest = { path: string; body: unknown };

export type ApiProtocolOptions = {
  transport: ApiTransport;
  model: string;
  // システムプロンプト (指示)
  system?: string;
  // 1 回の答えの長さの上限 (トークン)。Anthropic では必須なので、無ければ既定値を使う
  maxOutputTokens?: number;
};

export type ApiMessage = { role: 'user' | 'assistant'; text: string };

// 1 ターンの答えを受け取る先。プロバイダーごとのイベントの解釈 (ApiProvider.handleEvent) が呼ぶ
export type ApiTurnSink = {
  text(delta: string): void;
  thinking(delta: string): void;
  usage(usage: { input?: number; output?: number }): void;
  // サーバーがストリームの中で返したエラー。ターンは失敗で終わる
  fail(message: string): void;
};

// プロバイダーごとの違い (要求の組み立てと、SSE のイベントの解釈)
export type ApiProvider = {
  // ヘッダーの下に出す名前 (例: OpenAI API)
  label: string;
  buildRequest(messages: ApiMessage[], options: ApiProtocolOptions): ApiRequest;
  // SSE のイベント 1 つ。event は `event:` の行 (無ければ null)、data は `data:` の行をつないだもの
  handleEvent(event: string | null, data: string, sink: ApiTurnSink): void;
};

/** Server-Sent Events の本文を、届いた断片から 1 イベントずつに分ける。 */
export function createSseParser(onEvent: (event: string | null, data: string) => void) {
  let buffer = '';
  let event: string | null = null;
  let data: string[] = [];

  function dispatch() {
    if (data.length) onEvent(event, data.join('\n'));
    event = null;
    data = [];
  }

  function line(text: string) {
    if (text === '') return dispatch();
    if (text.startsWith(':')) return;
    const colon = text.indexOf(':');
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? '' : text.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }

  return {
    feed(chunk: string) {
      buffer += chunk;
      // 改行は CRLF / LF / CR のどれでもよい。末尾の CR は、続く LF と組かもしれないので次の断片まで待つ
      const pattern = /\r\n|\n|\r(?!$)/g;
      let start = 0;
      for (let match = pattern.exec(buffer); match; match = pattern.exec(buffer)) {
        line(buffer.slice(start, match.index));
        start = match.index + match[0].length;
      }
      buffer = buffer.slice(start);
    },
    // 本文の終わり。最後のイベントが空行で終わっていなくても渡す
    end() {
      if (buffer) line(buffer.replace(/\r$/, ''));
      buffer = '';
      dispatch();
    },
  };
}

/** HTTP のエラー応答の本文から、利用者に見せる文面を取り出す。 */
export function errorMessage(status: number, body: string): string {
  try {
    const parsed = JSON.parse(body);
    const message = parsed?.error?.message ?? parsed?.message;
    if (typeof message === 'string' && message) return `HTTP ${status}: ${message}`;
  } catch {
    // JSON でなければ本文をそのまま出す
  }
  const text = body.trim().slice(0, 500);
  return text ? `HTTP ${status}: ${text}` : `HTTP ${status}`;
}

/**
 * WebView から直接 fetch する口。トークンは `headers` に入れて渡す (WebView に載る)。
 * 送り先が WebView からの要求を許していること (CORS) が要る。
 */
export function createFetchTransport(config: { baseUrl: string; headers: Record<string, string>; fetch?: typeof fetch }): ApiTransport {
  const doFetch = config.fetch ?? globalThis.fetch.bind(globalThis);
  return {
    async post(request, onChunk, signal) {
      const response = await doFetch(config.baseUrl.replace(/\/$/, '') + request.path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...config.headers },
        body: JSON.stringify(request.body),
        signal,
      });
      if (!response.ok) throw new Error(errorMessage(response.status, await response.text()));
      if (!response.body) return onChunk(await response.text());
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        onChunk(decoder.decode(value, { stream: true }));
      }
      const rest = decoder.decode();
      if (rest) onChunk(rest);
    },
  };
}

export function createApiProtocol(host: ChatHost, options: ApiProtocolOptions, provider: ApiProvider): ChatProtocol {
  const messages: ApiMessage[] = [];
  let model = options.model;
  // 答えを待っているターン。中止した後や次のターンに移った後に届いた断片を、画面に混ぜない
  let current: { id: number; controller: AbortController; startedAt: number; text: string } | null = null;
  let turns = 0;

  function showSession() {
    host.setSession({ sessionId: '', model, detail: provider.label });
  }

  // 今のターンの、流れている途中の項目。host.items から探す (push した後の項目は、画面の側で包まれていることがある)
  function streamingItem(kind: 'text' | 'thinking', id: string) {
    for (let index = host.items.length - 1; index >= 0; index--) {
      const item = host.items[index];
      if (item.kind === 'user') return null;
      if (item.kind === kind && item.id === id) return item;
    }
    return null;
  }

  function append(kind: 'text' | 'thinking', turn: number, delta: string) {
    if (!delta) return;
    const id = `api-${kind}-${turn}`;
    const target = streamingItem(kind, id);
    if (target) target.text += delta;
    else host.push({ kind, id, text: delta, streaming: true });
    host.scrollToBottom();
  }

  function seconds(startedAt: number): string {
    return ((Date.now() - startedAt) / 1000).toFixed(1);
  }

  return {
    start() {
      showSession();
      host.setReady(true);
    },

    async listSessions() {
      return [];
    },

    handleMessage() {},

    async send(text: string) {
      const id = ++turns;
      const turn = { id, controller: new AbortController(), startedAt: Date.now(), text: '' };
      current = turn;
      messages.push({ role: 'user', text });
      const usage = { input: 0, output: 0 };
      let failure: string | null = null;
      const sink: ApiTurnSink = {
        text: (delta) => {
          if (current !== turn) return;
          turn.text += delta;
          append('text', id, delta);
        },
        thinking: (delta) => {
          if (current === turn) append('thinking', id, delta);
        },
        usage: (value) => {
          if (value.input !== undefined) usage.input = value.input;
          if (value.output !== undefined) usage.output = value.output;
        },
        fail: (message) => {
          failure ??= message;
        },
      };
      const parser = createSseParser((event, data) => provider.handleEvent(event, data, sink));
      try {
        await options.transport.post(provider.buildRequest(messages, { ...options, model }), (chunk) => {
          if (current === turn) parser.feed(chunk);
        }, turn.controller.signal);
        if (current === turn) parser.end();
      } catch (error) {
        failure ??= error instanceof Error ? error.message : String(error);
      }
      // 中止した (interrupt が片付け済み) か、次のターンに移っている
      if (current !== turn) return;
      current = null;
      finishInterruptedTurn(host);
      const succeeded = failure === null;
      // Anthropic は、最後以外の assistant の内容が空 (空白だけを含む) だと、以後の要求を全て 400 で断る。
      // 答えの文章が無いターン (失敗、拒否、SSE ではない本文) は、利用者のメッセージごと履歴から外す
      if (succeeded && turn.text.trim()) {
        messages.push({ role: 'assistant', text: turn.text });
        host.turnStarted?.();
      } else {
        messages.pop();
      }
      host.setBusy(false);
      const tokens = usage.input + usage.output;
      host.push({
        kind: 'result',
        summary: `${succeeded ? 'success' : 'error'} · ${seconds(turn.startedAt)}s · ${tokens} tokens`,
        at: Date.now(),
        finalText: succeeded ? turn.text : undefined,
      });
      if (failure !== null) host.note(failure, 'error');
      else if (!turn.text.trim()) host.note('(empty response)', 'error');
    },

    async respondPermission() {},

    async setModel(value: string) {
      if (!value) return;
      model = value;
      showSession();
      host.note(`model: ${value}`);
    },

    async interrupt() {
      const turn = current;
      if (!turn) return false;
      current = null;
      turn.controller.abort();
      // 途中までの答えは、文脈として残す。何も届いていなければ、利用者のメッセージごと履歴から外す
      if (turn.text.trim()) messages.push({ role: 'assistant', text: turn.text });
      else messages.pop();
      finishInterruptedTurn(host);
      host.setBusy(false);
      host.push({ kind: 'result', summary: `interrupted · ${seconds(turn.startedAt)}s`, at: Date.now() });
      host.note('(interrupted)');
      return true;
    },
  };
}

// SSE の data を JSON として読む。読めなければ null
export function parseJson(data: string): any {
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}
