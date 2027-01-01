// ACP (Agent Client Protocol) を話すエージェントの解釈。stdio の改行区切りの JSON-RPC 2.0。
// OpenCode (`opencode acp`) で確かめている (1.19.6)
import { contextUsage, finishInterruptedTurn, generatedIdPrefix, stringifyContent, type ChatHost, type ChatProtocol, type ModelChoice, type PermissionDecision, type PermissionItem, type ProtocolOptions, type SessionSummary } from './types.ts';

type ResponseHandler = { onResult: (result: any) => void; onError?: (message: string) => void };

const JSONRPC_METHOD_NOT_FOUND = -32601;
const PROTOCOL_VERSION = 1;

// ツールの種類 (ToolKind) ごとの表示名。種類の無いものはエージェントが付けた題を使う
const TOOL_KIND_LABELS: Record<string, string> = {
  read: 'Read',
  edit: 'Edit',
  delete: 'Delete',
  move: 'Move',
  search: 'Search',
  execute: 'Shell',
  think: 'Think',
  fetch: 'Fetch',
};

export type AcpOptions = {
  // 画面に出すエージェントの名前 (注記の文面に使う)
  agentName: string;
};

export function createAcpProtocol(host: ChatHost, options: ProtocolOptions, acp: AcpOptions): ChatProtocol {
  let nextRequestId = 1;
  const responseHandlers = new Map<number, ResponseHandler>();
  // 権限確認ごとに、許可と拒否で返す optionId
  const pendingPermissions = new Map<string | number, { allow: string | null; deny: string | null }>();
  // ツールの出力は、状態と別の更新で届くことがある (更新は変わった欄だけを送る)。終わった時に使うため、最後の出力を覚えておく
  const toolOutputs = new Map<string, string>();
  let sessionId: string | null = null;
  // セッションの作業ディレクトリ。分からない時 (リモートで指定が無い時) は "." を送り、相手の起動したディレクトリに任せる
  let sessionCwd: string | null = null;
  let canList = false;
  // ターンの始まり (送信した時刻) と、中止を求めたか
  let turnStartedAt = 0;
  let interrupting = false;
  let finalText: string | undefined;
  // 過去の会話を再生している間 (session/load の応答まで)。再生中の利用者のメッセージを画面の項目にする
  let replaying = false;
  // 履歴の再生を断ったのに session/load しか無い時は、再生される会話を捨てる (画面には既に残っている)
  let discardingHistory = false;
  // 直前に受けた本文・思考・利用者のメッセージの ID。messageId が無いエージェントでも、続きの差分を同じ項目に足す
  let lastChunk: { kind: 'text' | 'thinking' | 'user'; id: string } | null = null;
  const idPrefix = generatedIdPrefix();
  let chunkSerial = 0;
  let model = '';
  let mode = '';

  async function request(method: string, params: unknown, handler: ResponseHandler) {
    const id = nextRequestId++;
    responseHandlers.set(id, handler);
    const written = await host.write({ jsonrpc: '2.0', id, method, params });
    if (!written) {
      responseHandlers.delete(id);
      handler.onError?.('The request could not be sent');
    }
    return written;
  }

  function call(method: string, params: unknown): Promise<any> {
    return new Promise((resolve, reject) => {
      void request(method, params, { onResult: resolve, onError: (message) => reject(new Error(message)) });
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

  function closeStreaming() {
    for (let i = host.items.length - 1; i >= 0; i--) {
      const item = host.items[i];
      if (item.kind === 'user') break;
      if ((item.kind === 'text' || item.kind === 'thinking') && item.streaming) item.streaming = false;
    }
  }

  function chunkId(kind: 'text' | 'thinking' | 'user', messageId: unknown): string {
    if (typeof messageId === 'string' && messageId) return messageId;
    if (lastChunk?.kind === kind) return lastChunk.id;
    return `${kind}-${idPrefix}-${++chunkSerial}`;
  }

  function appendChunk(kind: 'text' | 'thinking' | 'user', messageId: unknown, content: any) {
    const text = content?.type === 'text' ? String(content.text ?? '') : content ? `[${content.type ?? 'unknown'}]` : '';
    const id = chunkId(kind, messageId);
    const continued = lastChunk?.kind === kind && lastChunk.id === id;
    lastChunk = { kind, id };
    if (kind === 'user') {
      // 利用者のメッセージは、こちらが送ったものを ChatTab が並べている。再生の時だけ項目にする
      if (!replaying) return;
      const last = host.items[host.items.length - 1];
      if (continued && last?.kind === 'user') last.text += text;
      else host.push({ kind: 'user', text });
      return;
    }
    finalText = undefined;
    const target = findItem(kind, id);
    if (target) target.text += text;
    else host.push({ kind, id, text, streaming: !replaying });
    if (kind === 'text') {
      if (!replaying) host.scrollToBottom();
      finalText = findItem('text', id)?.text;
    }
  }

  function toolName(update: any): string {
    return TOOL_KIND_LABELS[update.kind] ?? (typeof update.title === 'string' && update.title ? update.title : 'Tool');
  }

  function toolInput(update: any, previous: Record<string, unknown> = {}): Record<string, unknown> {
    const raw = update.rawInput && typeof update.rawInput === 'object' && Object.keys(update.rawInput).length > 0 ? update.rawInput : null;
    const input: Record<string, unknown> = raw ? { ...raw } : { ...previous };
    // 要約の表示 (command → file_path → description の順に使われる) に、エージェントが付けた題を出す
    if (typeof update.title === 'string' && update.title) input.description = update.title;
    else if (previous.description !== undefined && input.description === undefined) input.description = previous.description;
    return input;
  }

  // ツールの出力 (ToolCallContent の配列)。無ければ rawOutput
  function toolOutput(update: any): string | null {
    const parts: string[] = [];
    for (const block of update.content ?? []) {
      if (block?.type === 'content') parts.push(stringifyContent([block.content]));
      else if (block?.type === 'diff') parts.push(`--- ${block.path}\n${block.newText ?? ''}`);
      else if (block?.type === 'terminal') parts.push(`[terminal ${block.terminalId ?? ''}]`);
    }
    if (parts.length > 0) return parts.join('\n');
    const raw = update.rawOutput;
    if (raw === undefined || raw === null) return null;
    if (typeof raw?.output === 'string') return raw.output;
    return stringifyContent(raw);
  }

  function handleToolCall(update: any) {
    finalText = undefined;
    lastChunk = null;
    const id = String(update.toolCallId ?? '');
    let target = findItem('tool_use', id);
    if (!target) {
      host.push({ kind: 'tool_use', toolUseId: id, name: toolName(update), input: toolInput(update), result: null, isError: false });
      target = findItem('tool_use', id);
    } else {
      target.input = toolInput(update, target.input);
    }
    if (target) applyToolStatus(target, id, update);
  }

  function handleToolCallUpdate(update: any) {
    const id = String(update.toolCallId ?? '');
    const target = findItem('tool_use', id);
    if (!target) {
      handleToolCall(update);
      return;
    }
    // 種類が後から届くことがある (最初の tool_call は題だけ)
    if (update.kind && TOOL_KIND_LABELS[update.kind]) target.name = TOOL_KIND_LABELS[update.kind];
    target.input = toolInput(update, target.input);
    applyToolStatus(target, id, update);
  }

  // 実行中の途中経過は結果の欄に出さない (result が null であることが「実行中」の印なので)
  function applyToolStatus(target: Extract<(typeof host.items)[number], { kind: 'tool_use' }>, id: string, update: any) {
    const output = toolOutput(update);
    if (output !== null && output !== undefined) toolOutputs.set(id, output);
    if (update.status === 'completed' || update.status === 'failed') {
      const exit = update.rawOutput?.metadata?.exit;
      target.result = toolOutputs.get(id) ?? update.status;
      target.isError = update.status === 'failed' || (typeof exit === 'number' && exit !== 0);
      toolOutputs.delete(id);
    } else if (target.result !== null && output !== null && output !== undefined) {
      // 終わった後に出力だけが届いた
      target.result = output;
    }
  }

  function handleSessionUpdate(params: any) {
    if (sessionId && params.sessionId && params.sessionId !== sessionId) return;
    const update = params.update ?? {};
    if (discardingHistory && ['user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(update.sessionUpdate)) return;
    switch (update.sessionUpdate) {
      case 'user_message_chunk':
        appendChunk('user', update.messageId, update.content);
        break;
      case 'agent_message_chunk':
        appendChunk('text', update.messageId, update.content);
        break;
      case 'agent_thought_chunk':
        appendChunk('thinking', update.messageId, update.content);
        break;
      case 'tool_call':
        handleToolCall(update);
        break;
      case 'tool_call_update':
        handleToolCallUpdate(update);
        break;
      case 'available_commands_update':
        host.setCommands(
          (update.availableCommands ?? []).map((command: any) => ({
            name: String(command.name ?? ''),
            description: String(command.description ?? ''),
            argumentHint: String(command.input?.hint ?? ''),
          })),
        );
        break;
      case 'config_option_update':
        applyConfigOptions(update.configOptions);
        break;
      case 'current_mode_update':
        mode = String(update.currentModeId ?? mode);
        showSession();
        break;
      case 'usage_update': {
        const used = Number(update.used ?? 0);
        const size = Number(update.size ?? 0);
        host.setContextUsage?.(contextUsage(update.used, update.size));
        const parts = [size > 0 && !host.setContextUsage ? `context ${Math.round((used / size) * 100)}%` : null];
        if (update.cost && typeof update.cost.amount === 'number' && update.cost.amount > 0) parts.push(`$${update.cost.amount.toFixed(2)}`);
        const text = parts.filter(Boolean).join(' · ');
        host.setUsage(text || null);
        break;
      }
    }
  }

  // configOptions (session/new などの応答と config_option_update) からモデルとモードを読む
  function applyConfigOptions(configOptions: any) {
    if (!Array.isArray(configOptions)) return;
    for (const option of configOptions) {
      if (option?.category === 'model' || option?.id === 'model') {
        const before = model;
        model = String(option.currentValue ?? model);
        // モデルごとに上限が違う。OpenCode は次のターンの終わりまで新しい値を送らない (2.4.4 で確認)
        if (before && model !== before) host.setContextUsage?.(null);
        const choices: ModelChoice[] = (option.options ?? [])
          .filter((choice: any) => typeof choice?.value === 'string')
          .map((choice: any) => ({ value: choice.value, label: String(choice.name ?? choice.value) }));
        if (choices.length > 0) host.setModels(choices);
      } else if (option?.category === 'mode' || option?.id === 'mode') {
        mode = String(option.currentValue ?? mode);
      }
    }
    showSession();
  }

  function showSession() {
    if (!sessionId) return;
    host.setSession({ sessionId, model, detail: mode });
  }

  // セッションを始めた後に、本当の作業ディレクトリを一覧から知る ("." で始めた時)
  let cwdLearned: Promise<void> = Promise.resolve();
  async function learnCwd() {
    if (!canList || !sessionId || sessionCwd) return;
    try {
      const result = await call('session/list', {});
      const own = (result?.sessions ?? []).find((session: any) => session?.sessionId === sessionId);
      if (typeof own?.cwd === 'string' && own.cwd) {
        sessionCwd = own.cwd;
        host.setWorkingDirectory(own.cwd);
      }
    } catch {
      // 一覧に失敗しても会話はできる
    }
  }

  function handleServerRequest(id: string | number, method: string, params: any) {
    if (method === 'session/request_permission') {
      const choices: any[] = params.options ?? [];
      // 画面のボタンは Allow / Deny だけなので、その場限りの選択肢を選ぶ。無い時だけ「常に」の選択肢を使い、題にそう書く
      const pick = (once: string, always: string) => {
        const found = choices.find((choice) => choice?.kind === once) ?? choices.find((choice) => choice?.kind === always);
        return found ? { optionId: String(found.optionId), always: found.kind === always } : null;
      };
      const allow = pick('allow_once', 'allow_always');
      const deny = pick('reject_once', 'reject_always');
      pendingPermissions.set(id, { allow: allow?.optionId ?? null, deny: deny?.optionId ?? null });
      const toolCall = params.toolCall ?? {};
      const tool = toolCall.toolCallId ? findItem('tool_use', String(toolCall.toolCallId)) : null;
      const remembered = [allow?.always ? 'Allow is remembered' : null, deny?.always ? 'Deny is remembered' : null].filter(Boolean);
      const title = typeof toolCall.title === 'string' ? toolCall.title : '';
      host.push({
        kind: 'permission',
        requestId: id,
        toolName: TOOL_KIND_LABELS[toolCall.kind] ?? tool?.name ?? 'Tool',
        // カードは説明の末尾を切り詰めるので、前に置く
        description: remembered.length > 0 ? `(${remembered.join(', ')}) ${title}` : title,
        input: toolInput(toolCall, tool?.input ?? {}),
        decision: null,
      });
      host.scrollToBottom();
      return;
    }
    // ファイルの読み書きと端末の機能は initialize で申告していない。OpenCode は申告に関わらず
    // fs/write_text_file を送るが、書き込みは自分で済ませており、エラーを返しても続ける (1.19.6 で確認)
    host.write({ jsonrpc: '2.0', id, error: { code: JSONRPC_METHOD_NOT_FOUND, message: `Unsupported request: ${method}` } });
    if (!method.startsWith('fs/')) host.note(`Unsupported request: ${method}`, 'error');
  }

  function endTurn(result: any) {
    const stopReason = String(result?.stopReason ?? 'end_turn');
    const cancelled = stopReason === 'cancelled' || interrupting;
    const seconds = ((Date.now() - turnStartedAt) / 1000).toFixed(1);
    const tokens = result?.usage?.totalTokens;
    const summary = [stopReason, `${seconds}s`, typeof tokens === 'number' ? `${tokens} tokens` : null].filter(Boolean).join(' · ');
    closeStreaming();
    host.push({ kind: 'result', summary, at: Date.now(), finalText: cancelled ? undefined : finalText });
    finishTurn(cancelled);
  }

  function finishTurn(cancelled: boolean) {
    interrupting = false;
    lastChunk = null;
    host.setBusy(false);
    if (cancelled) {
      finishInterruptedTurn(host);
      host.note('(interrupted)');
    }
  }

  return {
    start(context?: { cwd: string | null }) {
      sessionCwd = context?.cwd ?? null;
      const fail = (message: string) => host.note(`Failed to start the ${acp.agentName} session: ${message}`, 'error');
      void (async () => {
        let init: any;
        try {
          init = await call('initialize', {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            clientInfo: { name: options.clientInfo?.name ?? 'beckwell', title: options.clientInfo?.title ?? 'Beckwell', version: options.clientInfo?.version ?? '0' },
          });
        } catch (e) {
          fail((e as Error).message);
          return;
        }
        const capabilities = init?.agentCapabilities ?? {};
        canList = Boolean(capabilities.sessionCapabilities?.list);
        // ACP の cwd は絶対パス。設定に書かれた `~/...` や相対パスは、起動のスクリプトが移動済みなので "." で渡す
        if (sessionCwd && !sessionCwd.startsWith('/')) sessionCwd = null;
        const cwd = sessionCwd ?? '.';
        try {
          if (options.resume) {
            const replay = options.replayHistory !== false && capabilities.loadSession;
            replaying = Boolean(replay);
            sessionId = options.resume;
            const method = replay ? 'session/load' : capabilities.sessionCapabilities?.resume ? 'session/resume' : 'session/load';
            discardingHistory = !replay && method === 'session/load';
            const result = await call(method, { sessionId: options.resume, cwd, mcpServers: [] });
            replaying = false;
            discardingHistory = false;
            lastChunk = null;
            closeStreaming();
            applyConfigOptions(result?.configOptions);
            host.note(`resumed session ${sessionId}`);
          } else {
            const result = await call('session/new', { cwd, mcpServers: [] });
            sessionId = String(result?.sessionId ?? '') || null;
            applyConfigOptions(result?.configOptions);
          }
        } catch (e) {
          replaying = false;
          discardingHistory = false;
          if (options.resume) sessionId = null;
          fail((e as Error).message);
          return;
        }
        if (!sessionId) {
          fail('no session ID');
          return;
        }
        showSession();
        if (sessionCwd) host.setWorkingDirectory(sessionCwd);
        // 起動の引数でモデルを渡せないので、セッションを始めてから切り替える
        if (options.model && options.model !== model) {
          try {
            applyConfigOptions((await call('session/set_config_option', { sessionId, configId: 'model', value: options.model }))?.configOptions);
          } catch (e) {
            host.note(`Could not switch the model to ${options.model}: ${(e as Error).message}`, 'error');
          }
        }
        // 一覧が返らないエージェントでも会話は始められるよう、待たずに ready にする。過去のセッションの一覧だけが、これを待つ
        cwdLearned = learnCwd();
        host.setReady(true);
      })();
    },

    async listSessions() {
      if (!canList) return [];
      await cwdLearned;
      const result = await call('session/list', sessionCwd ? { cwd: sessionCwd } : {});
      return (result?.sessions ?? [])
        .filter((session: any) => session?.sessionId && session.sessionId !== sessionId)
        .map((session: any): SessionSummary => {
          const updated = typeof session.updatedAt === 'string' ? Date.parse(session.updatedAt) : NaN;
          return { id: String(session.sessionId), title: String(session.title ?? '').trim(), updatedAt: Number.isNaN(updated) ? null : Math.floor(updated / 1000) };
        });
    },

    handleMessage(message: any) {
      const hasId = message.id !== undefined && message.id !== null;
      if (typeof message.method === 'string') {
        if (hasId) handleServerRequest(message.id, message.method, message.params ?? {});
        else if (message.method === 'session/update') handleSessionUpdate(message.params ?? {});
        return;
      }
      if (!hasId) return;
      const handler = responseHandlers.get(message.id);
      responseHandlers.delete(message.id);
      if (message.error) {
        const text = stringifyContent(message.error.message ?? message.error);
        if (handler?.onError) handler.onError(text);
        else host.note(text, 'error');
      } else {
        handler?.onResult(message.result);
      }
    },

    async send(text: string) {
      finalText = undefined;
      if (!sessionId) {
        host.setBusy(false);
        host.note(`The ${acp.agentName} session is not ready`, 'error');
        return;
      }
      turnStartedAt = Date.now();
      interrupting = false;
      lastChunk = null;
      // session/prompt の応答はターンが終わった時に届く
      const written = await request(
        'session/prompt',
        { sessionId, prompt: [{ type: 'text', text }] },
        {
          onResult: endTurn,
          onError: (message) => {
            closeStreaming();
            host.note(message, 'error');
            finishTurn(interrupting);
          },
        },
      );
      if (written) host.turnStarted?.();
    },

    async interrupt() {
      if (!sessionId) return false;
      interrupting = true;
      const written = await host.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
      if (!written) {
        interrupting = false;
        return false;
      }
      // ACP は、中止したターンの答えていない権限確認に cancelled を返すよう求めている
      for (const requestId of [...pendingPermissions.keys()]) {
        if (!(await host.write({ jsonrpc: '2.0', id: requestId, result: { outcome: { outcome: 'cancelled' } } }))) continue;
        pendingPermissions.delete(requestId);
        const card = host.items.find((item) => item.kind === 'permission' && item.requestId === requestId && !item.decision);
        if (card && card.kind === 'permission') card.decision = 'cancelled';
      }
      return true;
    },

    async setModel(value: string) {
      if (!sessionId) return;
      // 既定のモデル (空) に戻す要求は ACP に無い。次に起動した時は切り替えないので、既定に戻る
      if (!value) {
        host.note(`${acp.agentName} switches back to its default model when the session restarts`);
        return;
      }
      try {
        applyConfigOptions((await call('session/set_config_option', { sessionId, configId: 'model', value }))?.configOptions);
      } catch (e) {
        host.note(`Could not switch the model to ${value}: ${(e as Error).message}`, 'error');
      }
    },

    async respondPermission(item: PermissionItem, decision: PermissionDecision) {
      const pending = pendingPermissions.get(item.requestId);
      const optionId = decision === 'allow' ? pending?.allow : decision === 'deny' ? pending?.deny : null;
      const outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
      const written = await host.write({ jsonrpc: '2.0', id: item.requestId, result: { outcome } });
      if (written) pendingPermissions.delete(item.requestId);
      else item.decision = null;
    },
  };
}
