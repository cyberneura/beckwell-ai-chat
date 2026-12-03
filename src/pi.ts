// pi (`pi --mode rpc`) の解釈。stdio の JSONL で、こちらは {id, type, ...} のコマンドを送り、
// pi は {type: "response", id, command, success, data} の応答とイベントを返す。1.6.1 で確かめている。
// pi はツールの実行に権限の確認をしない。確認の画面が出るのは、拡張が extension_ui_request で尋ねた時だけ
import { finishInterruptedTurn, generatedIdPrefix, stringifyContent, type ChatHost, type ChatProtocol, type PermissionDecision, type PermissionItem, type ProtocolOptions, type Question, type QuestionItem, type SessionSummary } from './types.ts';

type ResponseHandler = { resolve: (data: any) => void; reject: (error: Error) => void };

// 拡張の問いの種類ごとの、答えの返し方
type PendingUiRequest = { method: 'confirm' | 'select' | 'input' | 'editor'; question: string };

export function createPiProtocol(host: ChatHost, options: ProtocolOptions): ChatProtocol {
  let nextRequestId = 1;
  const responseHandlers = new Map<string, ResponseHandler>();
  const pendingUi = new Map<string, PendingUiRequest>();
  let sessionId = '';
  let model = '';
  let thinkingLevel = '';
  // 書いている途中のアシスタントのメッセージ。content の位置 (contentIndex) ごとに項目を分ける
  const idPrefix = generatedIdPrefix();
  let messageSerial = 0;
  let messageKey: string | null = null;
  let turnStartedAt = 0;
  let turnTokens = 0;
  let turnCost = 0;
  let finalText: string | undefined;

  function command(type: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = `beckwell-${nextRequestId++}`;
    return new Promise((resolve, reject) => {
      responseHandlers.set(id, { resolve, reject });
      void host.write({ id, type, ...params }).then((written) => {
        if (written) return;
        responseHandlers.delete(id);
        reject(new Error('The command could not be sent'));
      });
    });
  }

  function findItem<K extends 'text' | 'thinking' | 'tool_use'>(kind: K, id: string) {
    for (let i = host.items.length - 1; i >= 0; i--) {
      const item = host.items[i];
      if (item.kind === kind && (item.kind === 'tool_use' ? item.toolUseId === id : (item as any).id === id)) {
        return item as Extract<(typeof host.items)[number], { kind: K }>;
      }
    }
    return null;
  }

  function blockId(contentIndex: unknown) {
    return `${messageKey ?? `pi-${idPrefix}-${++messageSerial}`}:${Number(contentIndex ?? 0)}`;
  }

  function appendText(kind: 'text' | 'thinking', id: string, delta: string) {
    const target = findItem(kind, id);
    if (target) target.text += delta;
    else host.push({ kind, id, text: delta, streaming: true });
    if (kind === 'text') host.scrollToBottom();
  }

  // 終わったブロックの本文で置き換える (差分を足した結果より、確定した本文を正とする)
  function settleText(kind: 'text' | 'thinking', id: string, text: string) {
    const target = findItem(kind, id);
    if (target) {
      if (text) target.text = text;
      target.streaming = false;
    } else if (text) {
      host.push({ kind, id, text, streaming: false });
    }
  }

  function textOf(content: unknown): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
      .filter((block: any) => block?.type === 'text')
      .map((block: any) => String(block.text ?? ''))
      .join('\n');
  }

  function toolResultText(result: any): string {
    if (result === undefined || result === null) return '';
    if (Array.isArray(result.content)) return stringifyContent(result.content);
    return stringifyContent(result);
  }

  // アシスタントのメッセージ (message_end の確定したもの、または再生する過去のもの) を画面の項目にする
  function showAssistantMessage(message: any, key: string, streaming: boolean) {
    const content: any[] = Array.isArray(message.content) ? message.content : [];
    content.forEach((block, index) => {
      const id = `${key}:${index}`;
      if (block?.type === 'text') settleText('text', id, String(block.text ?? ''));
      else if (block?.type === 'thinking' && !block.redacted) settleText('thinking', id, String(block.thinking ?? ''));
      else if (block?.type === 'toolCall' && !streaming && !findItem('tool_use', String(block.id))) {
        host.push({ kind: 'tool_use', toolUseId: String(block.id), name: String(block.name ?? 'tool'), input: block.arguments ?? {}, result: null, isError: false });
      }
    });
    const text = textOf(content);
    if (text) finalText = text;
    if (message.stopReason === 'error' && message.errorMessage) host.note(String(message.errorMessage), 'error');
  }

  function showToolResult(toolCallId: string, toolName: string, args: unknown, result: any, isError: boolean) {
    let target = findItem('tool_use', toolCallId);
    if (!target) {
      host.push({ kind: 'tool_use', toolUseId: toolCallId, name: toolName || 'tool', input: (args as Record<string, unknown>) ?? {}, result: null, isError: false });
      target = findItem('tool_use', toolCallId);
    }
    if (!target) return;
    target.result = toolResultText(result);
    target.isError = Boolean(isError);
  }

  // 続きから始めたセッションの、それまでの会話を画面に並べる
  function showHistory(messages: any[]) {
    messages.forEach((message, index) => {
      if (message?.role === 'user') {
        const text = textOf(message.content);
        if (text) host.push({ kind: 'user', text });
      } else if (message?.role === 'assistant') {
        showAssistantMessage(message, `history-${index}`, false);
      } else if (message?.role === 'toolResult') {
        showToolResult(String(message.toolCallId), String(message.toolName ?? ''), undefined, message, message.isError);
      }
    });
    finalText = undefined;
  }

  function showSession() {
    if (!sessionId) return;
    host.setSession({ sessionId, model, detail: thinkingLevel && thinkingLevel !== 'off' ? `thinking ${thinkingLevel}` : '' });
  }

  function modelName(value: any): string {
    if (!value || typeof value !== 'object' || !value.id || value.id === 'unknown') return '';
    return value.provider ? `${value.provider}/${value.id}` : String(value.id);
  }

  function handleEvent(event: any) {
    switch (event.type) {
      case 'message_start':
        if (event.message?.role === 'assistant') messageKey = `pi-${idPrefix}-${++messageSerial}`;
        break;
      case 'message_update': {
        const update = event.assistantMessageEvent ?? {};
        if (update.type === 'text_delta') {
          finalText = undefined;
          appendText('text', blockId(update.contentIndex), String(update.delta ?? ''));
        } else if (update.type === 'thinking_delta') {
          appendText('thinking', blockId(update.contentIndex), String(update.delta ?? ''));
        } else if (update.type === 'text_end') {
          settleText('text', blockId(update.contentIndex), String(update.content ?? ''));
        } else if (update.type === 'thinking_end') {
          settleText('thinking', blockId(update.contentIndex), String(update.content ?? ''));
        }
        break;
      }
      case 'message_end':
        if (event.message?.role === 'assistant') {
          showAssistantMessage(event.message, messageKey ?? `pi-${idPrefix}-${++messageSerial}`, true);
          turnTokens += Number(event.message.usage?.totalTokens ?? 0);
          turnCost += Number(event.message.usage?.cost?.total ?? 0);
          messageKey = null;
        }
        break;
      case 'tool_execution_start':
        finalText = undefined;
        if (!findItem('tool_use', String(event.toolCallId))) {
          host.push({ kind: 'tool_use', toolUseId: String(event.toolCallId), name: String(event.toolName ?? 'tool'), input: event.args ?? {}, result: null, isError: false });
          host.scrollToBottom();
        }
        break;
      case 'tool_execution_end':
        showToolResult(String(event.toolCallId), String(event.toolName ?? ''), event.args, event.result, event.isError);
        break;
      case 'agent_settled':
        endTurn(Boolean(event.aborted));
        break;
      case 'auto_retry_start':
        host.note(`retrying (${event.attempt}/${event.maxAttempts}): ${event.errorMessage ?? ''}`);
        break;
      case 'auto_retry_end':
        if (event.success === false && event.finalError) host.note(String(event.finalError), 'error');
        break;
      case 'compaction_start':
        host.note('compacting the conversation');
        break;
      case 'compaction_end':
        if (event.errorMessage) host.note(`Compaction failed: ${event.errorMessage}`, 'error');
        break;
      case 'thinking_level_changed':
        thinkingLevel = String(event.level ?? thinkingLevel);
        showSession();
        break;
      case 'extension_error':
        host.note(`Extension error (${event.extensionPath ?? ''}): ${event.error ?? ''}`, 'error');
        break;
      case 'extension_ui_request':
        handleUiRequest(event);
        break;
    }
  }

  function endTurn(aborted: boolean) {
    for (const item of host.items) {
      if ((item.kind === 'text' || item.kind === 'thinking') && item.streaming) item.streaming = false;
    }
    const seconds = ((Date.now() - turnStartedAt) / 1000).toFixed(1);
    const parts = [aborted ? 'aborted' : 'completed', `${seconds}s`, `${turnTokens} tokens`];
    if (turnCost > 0) parts.push(`$${turnCost.toFixed(4)}`);
    host.push({ kind: 'result', summary: parts.join(' · '), at: Date.now(), finalText: aborted ? undefined : finalText });
    messageKey = null;
    host.setBusy(false);
    if (aborted) {
      finishInterruptedTurn(host);
      host.note('(interrupted)');
    }
  }

  // 拡張の問い。確認 (confirm) は権限確認の項目に、選択と入力は質問の項目にする
  function handleUiRequest(request: any) {
    const id = String(request.id ?? '');
    const title = String(request.title ?? '');
    switch (request.method) {
      case 'confirm':
        pendingUi.set(id, { method: 'confirm', question: title });
        host.push({ kind: 'permission', requestId: id, toolName: 'Confirm', description: [title, request.message].filter(Boolean).join(': '), input: {}, decision: null });
        break;
      case 'select':
      case 'input':
      case 'editor': {
        const question: Question = {
          question: title,
          header: '',
          description: '',
          kind: request.method === 'select' ? 'choice' : 'text',
          options: request.method === 'select' ? (request.options ?? []).map((label: unknown) => ({ label: String(label), description: '' })) : [],
          multiSelect: false,
          placeholder: String(request.placeholder ?? request.prefill ?? ''),
          min: null,
          max: null,
          step: null,
          unit: '',
        };
        pendingUi.set(id, { method: request.method, question: title });
        host.push({ kind: 'question', requestId: id, input: {}, title, questions: [question], decision: null, answers: {} });
        break;
      }
      case 'notify':
        host.note(String(request.message ?? ''), request.notifyType === 'error' ? 'error' : 'info');
        return;
      // setStatus / setWidget / setTitle / set_editor_text は返事が要らず、画面に当てるものも無い
      default:
        return;
    }
    host.scrollToBottom();
    // 時間切れになると pi が既定の値で済ませるので、押せないようにする
    const timeout = Number(request.timeout ?? 0);
    if (timeout > 0) {
      setTimeout(() => {
        if (!pendingUi.delete(id)) return;
        const item = host.items.find((i) => (i.kind === 'permission' || i.kind === 'question') && i.requestId === id);
        if (!item || (item.kind !== 'permission' && item.kind !== 'question') || item.decision) return;
        item.decision = 'cancelled';
        // 画面に知らせる。Svelte でない画面は、ChatHost のメソッドが呼ばれた時にしか描き直さない
        host.note('pi stopped waiting for the answer');
      }, timeout);
    }
  }

  async function respondUi(id: string, response: Record<string, unknown>) {
    const written = await host.write({ type: 'extension_ui_response', id, ...response });
    if (written) pendingUi.delete(id);
    return written;
  }

  return {
    start() {
      void (async () => {
        try {
          const state = await command('get_state');
          sessionId = String(state?.sessionId ?? '');
          model = modelName(state?.model);
          thinkingLevel = String(state?.thinkingLevel ?? '');
          showSession();
          if (!model) host.note('pi has no model. Set an API key for a provider (for example OPENAI_API_KEY) on the target, or log in with `pi auth`', 'error');
          if (options.resume) {
            if (options.replayHistory !== false) showHistory((await command('get_messages'))?.messages ?? []);
            host.note(`resumed session ${sessionId}`);
          }
        } catch (e) {
          host.note(`Failed to start pi: ${(e as Error).message}`, 'error');
          return;
        }
        host.setReady(true);
        // 一覧が取れなくても会話はできる
        command('get_available_models')
          .then((data) =>
            host.setModels(
              (data?.models ?? [])
                .map((m: any) => ({ value: modelName(m), label: String(m?.name ?? modelName(m)) }))
                .filter((m: { value: string }) => m.value),
            ),
          )
          .catch(() => {});
        command('get_commands')
          .then((data) =>
            host.setCommands(
              (data?.commands ?? []).map((c: any) => ({ name: String(c?.name ?? ''), description: String(c?.description ?? ''), argumentHint: '' })),
            ),
          )
          .catch(() => {});
      })();
    },

    // pi の RPC には過去のセッションの一覧を返すコマンドが無い
    async listSessions(): Promise<SessionSummary[]> {
      return [];
    },

    handleMessage(message: any) {
      if (message?.type === 'response') {
        const id = typeof message.id === 'string' ? message.id : null;
        const handler = id ? responseHandlers.get(id) : undefined;
        if (!handler || !id) {
          if (message.success === false && message.error) host.note(String(message.error), 'error');
          return;
        }
        responseHandlers.delete(id);
        if (message.success === false) handler.reject(new Error(String(message.error ?? `${message.command} failed`)));
        else handler.resolve(message.data);
        return;
      }
      if (message && typeof message.type === 'string') handleEvent(message);
    },

    async send(text: string) {
      finalText = undefined;
      turnStartedAt = Date.now();
      turnTokens = 0;
      turnCost = 0;
      try {
        const data = await command('prompt', { message: text });
        host.turnStarted?.();
        // 拡張のコマンドなど、エージェントを動かさずに済んだものには agent_settled が届かない
        if (data?.disposition === 'handled') host.setBusy(false);
      } catch (e) {
        host.setBusy(false);
        host.note((e as Error).message, 'error');
      }
    },

    async interrupt() {
      // abort の応答は pi が止まり終えてから届く。止まったことは agent_settled (aborted) で知る
      const id = `beckwell-${nextRequestId++}`;
      return host.write({ id, type: 'abort' });
    },

    async setModel(value: string) {
      // 既定のモデル (空) に戻す RPC は無い。次に起動した時は --model を渡さないので、既定に戻る
      if (!value) {
        host.note('pi switches back to its default model when the session restarts');
        return;
      }
      const slash = value.indexOf('/');
      if (slash <= 0) return;
      try {
        const data = await command('set_model', { provider: value.slice(0, slash), modelId: value.slice(slash + 1) });
        model = modelName(data) || value;
        showSession();
      } catch (e) {
        host.note(`Could not switch the model to ${value}: ${(e as Error).message}`, 'error');
      }
    },

    async respondPermission(item: PermissionItem, decision: PermissionDecision) {
      const id = String(item.requestId);
      if (!pendingUi.has(id)) return;
      const written = await respondUi(id, decision === 'cancelled' ? { cancelled: true } : { confirmed: decision === 'allow' });
      if (!written) item.decision = null;
    },

    async answerQuestion(item: QuestionItem, answers: Record<string, string> | null) {
      const id = String(item.requestId);
      const pending = pendingUi.get(id);
      if (!pending) return;
      const answer = answers?.[pending.question];
      const written = await respondUi(id, answers && answer !== undefined ? { value: answer } : { cancelled: true });
      if (!written) item.decision = null;
    },
  };
}
