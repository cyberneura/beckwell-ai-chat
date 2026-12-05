// Aider の解釈。aider には機械向けの通信のモードが無いので、aider の Python の中で動く中継 (aider-bridge.py) と
// JSONL で話す。中継の起動 (aider が入った Python を探して `-c <aider-bridge.py>` で動かす) はアプリの役目。
// aider-chat 0.86 で確かめている。
// aider にはセッションの ID も過去のセッションの一覧も無い (会話の記録は作業ディレクトリの .aider.chat.history.md だけ)
import { finishInterruptedTurn, generatedIdPrefix, type ChatHost, type ChatProtocol, type NoteLevel, type PermissionDecision, type PermissionItem, type ProtocolOptions, type Question, type QuestionItem, type SessionSummary } from './types.ts';

// aider の確認 (confirm_ask) で選べるもの。yes / no のほかは、ConfirmGroup (複数のファイルや URL をまとめて尋ねる) と
// 「二度と尋ねない」がある時だけ付く
const CONFIRM_LABELS: Record<string, string> = {
  yes: 'Yes',
  no: 'No',
  all: 'Yes to all',
  skip: 'Skip all',
  dont: "Don't ask again",
};

// bridgeId は中継が振った番号 (プロセスごとに 1 から)。画面の項目の requestId には、起動し直しても前の項目と
// 重ならないよう、プロトコルごとの頭を付けたものを使う
type PendingRequest =
  | { kind: 'confirm'; bridgeId: number; question: string; options: string[] }
  | { kind: 'prompt'; bridgeId: number; question: string };

export function createAiderProtocol(host: ChatHost, _options: ProtocolOptions): ChatProtocol {
  const idPrefix = generatedIdPrefix();
  const pending = new Map<string, PendingRequest>();
  let model = '';
  let detail = '';
  let turnStartedAt = 0;
  let finalText: string | undefined;
  let commitSerial = 0;
  // 続けて届いた aider の出力の行は、1 つの注記にまとめる (/tokens の表などが 1 行ずつ届く)
  let openNote: { level: NoteLevel } | null = null;

  function itemId(message: unknown, kind: 'text' | 'thinking') {
    return `aider-${idPrefix}-${Number(message ?? 0)}-${kind}`;
  }

  function findItem(kind: 'text' | 'thinking', id: string) {
    for (let i = host.items.length - 1; i >= 0; i--) {
      const item = host.items[i];
      if (item.kind === kind && item.id === id) return item;
    }
    return null;
  }

  function appendText(kind: 'text' | 'thinking', id: string, delta: string) {
    const target = findItem(kind, id);
    if (target) target.text += delta;
    else host.push({ kind, id, text: delta.replace(/^\s+/, ''), streaming: true });
    if (kind === 'text') host.scrollToBottom();
  }

  function settleMessage(message: unknown) {
    for (const kind of ['thinking', 'text'] as const) {
      const target = findItem(kind, itemId(message, kind));
      if (!target) continue;
      target.text = target.text.trim();
      target.streaming = false;
      if (kind === 'text' && target.text) finalText = target.text;
    }
  }

  function output(text: string, level: NoteLevel) {
    const last = host.items[host.items.length - 1];
    if (openNote && openNote.level === level && last?.kind === 'note' && last.level === level) {
      last.text += `\n${text}`;
      host.scrollToBottom();
      return;
    }
    host.note(text, level);
    openNote = { level };
  }

  function showState(state: any) {
    if (typeof state?.model === 'string' && state.model) model = state.model;
    const parts: string[] = [];
    if (state?.editFormat) parts.push(String(state.editFormat));
    if (Array.isArray(state?.files)) parts.push(`${state.files.length} file${state.files.length === 1 ? '' : 's'}`);
    if (Array.isArray(state?.readOnlyFiles) && state.readOnlyFiles.length > 0) parts.push(`${state.readOnlyFiles.length} read-only`);
    if (parts.length > 0) detail = parts.join(' · ');
    host.setSession({ sessionId: '', model, detail });
    if (typeof state?.root === 'string' && state.root) host.setWorkingDirectory(state.root);
  }

  function requestKey(bridgeId: unknown) {
    return `aider-${idPrefix}-request-${Number(bridgeId)}`;
  }

  function showRequest(request: any) {
    const bridgeId = Number(request.id);
    const id = requestKey(bridgeId);
    const question = String(request.question ?? '');
    const subject = String(request.subject ?? '');
    if (request.kind === 'confirm') {
      const options: string[] = Array.isArray(request.options) ? request.options.map(String) : ['yes', 'no'];
      pending.set(id, { kind: 'confirm', bridgeId, question, options });
      if (options.length === 2 && options.includes('yes') && options.includes('no')) {
        host.push({ kind: 'permission', requestId: id, toolName: 'Confirm', description: [question, subject].filter(Boolean).join('\n'), input: subject ? { subject } : {}, decision: null });
      } else {
        host.push({
          kind: 'question',
          requestId: id,
          input: subject ? { subject } : {},
          title: question,
          questions: [questionOf(question, subject, 'choice', options.map((o) => ({ label: CONFIRM_LABELS[o] ?? o, description: '' })), '')],
          decision: null,
          answers: {},
        });
      }
    } else if (request.kind === 'prompt') {
      pending.set(id, { kind: 'prompt', bridgeId, question });
      host.push({ kind: 'question', requestId: id, input: {}, title: question, questions: [questionOf(question, subject, 'text', [], String(request.default ?? ''))], decision: null, answers: {} });
    } else {
      return;
    }
    host.scrollToBottom();
  }

  function questionOf(question: string, description: string, kind: 'choice' | 'text', options: Question['options'], placeholder: string): Question {
    return { question, header: '', description, kind, options, multiSelect: false, placeholder, min: null, max: null, step: null, unit: '' };
  }

  // aider が問いを取り下げた (中止された)。答えられないようにする
  // 画面は答えを書く前に decision を付けるので、まだ届けていない答え (pending に残っている) も取り下げる
  function cancelRequest(id: string) {
    const undelivered = pending.delete(id);
    const item = host.items.find((i) => (i.kind === 'permission' || i.kind === 'question') && String(i.requestId) === id);
    if (item && (item.kind === 'permission' || item.kind === 'question') && (undelivered || !item.decision)) item.decision = 'cancelled';
  }

  function endTurn(message: any) {
    for (const item of host.items) {
      if ((item.kind === 'text' || item.kind === 'thinking') && item.streaming) item.streaming = false;
    }
    for (const id of [...pending.keys()]) cancelRequest(id);
    const interrupted = Boolean(message.interrupted);
    const seconds = ((Date.now() - turnStartedAt) / 1000).toFixed(1);
    const tokens = Number(message.tokensSent ?? 0) + Number(message.tokensReceived ?? 0);
    const cost = Number(message.cost ?? 0);
    const parts = [interrupted ? 'interrupted' : 'completed', `${seconds}s`];
    if (tokens > 0) parts.push(`${tokens} tokens`);
    if (cost > 0) parts.push(`$${cost.toFixed(4)}`);
    host.push({ kind: 'result', summary: parts.join(' · '), at: Date.now(), finalText: interrupted ? undefined : finalText });
    finalText = undefined;
    if (message.model !== undefined) showState(message);
    host.setBusy(false);
    if (interrupted) {
      finishInterruptedTurn(host);
      host.note('(interrupted)');
    }
  }

  function handle(message: any) {
    switch (message.type) {
      case 'ready':
        showState(message);
        host.setCommands(
          (Array.isArray(message.commands) ? message.commands : []).map((c: any) => ({ name: String(c?.name ?? ''), description: String(c?.description ?? ''), argumentHint: '' })),
        );
        host.setReady(true);
        return;
      case 'state':
        showState(message);
        return;
      case 'output':
        output(String(message.text ?? ''), message.level === 'error' ? 'error' : 'info');
        return;
      case 'text_delta':
        finalText = undefined;
        appendText('text', itemId(message.message, 'text'), String(message.text ?? ''));
        break;
      case 'thinking_delta':
        appendText('thinking', itemId(message.message, 'thinking'), String(message.text ?? ''));
        break;
      case 'message_end':
        settleMessage(message.message);
        break;
      case 'assistant': {
        // ストリーミングしない時 (--no-stream) の答え
        const text = String(message.text ?? '').trim();
        if (text) {
          host.push({ kind: 'text', text, streaming: false });
          finalText = text;
          host.scrollToBottom();
        }
        break;
      }
      case 'request':
        showRequest(message);
        break;
      case 'request_cancelled':
        cancelRequest(requestKey(message.id));
        break;
      case 'commit':
        host.push({
          kind: 'tool_use',
          toolUseId: `aider-${idPrefix}-commit-${++commitSerial}`,
          name: 'Commit',
          input: { hash: String(message.hash ?? ''), message: String(message.message ?? '') },
          result: String(message.diff || message.message || ''),
          isError: false,
        });
        host.scrollToBottom();
        break;
      case 'turn_end':
        endTurn(message);
        break;
      case 'fatal':
        host.note(String(message.message ?? 'aider failed to start'), 'error');
        break;
      default:
        return;
    }
    openNote = null;
  }

  // 書けなかった時は、答えていない状態に戻す。ただし待つ間に aider が取り下げた問い (中止、ターンの終わり) は
  // 閉じたままにする (戻しても答えを送る先が無い)
  async function respond(id: string, request: PendingRequest, response: Record<string, unknown>) {
    const written = await host.write({ type: 'response', id: request.bridgeId, ...response });
    if (written) {
      pending.delete(id);
      return;
    }
    if (!pending.has(id)) return;
    const item = host.items.find((i) => (i.kind === 'permission' || i.kind === 'question') && String(i.requestId) === id);
    if (item && (item.kind === 'permission' || item.kind === 'question')) item.decision = null;
  }

  return {
    // 中継が aider を起動し終えると ready が届く (起動の途中で、git リポジトリの作成などの確認が届くことがある)
    start() {},

    async listSessions(): Promise<SessionSummary[]> {
      return [];
    },

    handleMessage(message: any) {
      if (message && typeof message.type === 'string') handle(message);
    },

    async send(text: string) {
      finalText = undefined;
      turnStartedAt = Date.now();
      openNote = null;
      if (await host.write({ type: 'prompt', text })) host.turnStarted?.();
      else host.setBusy(false);
    },

    // 中継が aider の中で KeyboardInterrupt を起こす (端末の ^C と同じ)。止まると turn_end (interrupted) が届く
    async interrupt() {
      return host.write({ type: 'interrupt' });
    },

    async respondPermission(item: PermissionItem, decision: PermissionDecision) {
      const id = String(item.requestId);
      const request = pending.get(id);
      if (!request) return;
      await respond(id, request, { answer: decision === 'allow' ? 'yes' : 'no' });
    },

    async answerQuestion(item: QuestionItem, answers: Record<string, string> | null) {
      const id = String(item.requestId);
      const request = pending.get(id);
      if (!request) return;
      const answer = answers?.[request.question];
      let response: Record<string, unknown>;
      if (request.kind === 'confirm') {
        const chosen = request.options.find((o) => (CONFIRM_LABELS[o] ?? o) === answer);
        response = { answer: chosen ?? 'no' };
      } else {
        // 断った時は aider の既定の値
        response = answers && answer !== undefined ? { text: answer } : {};
      }
      await respond(id, request, response);
    },
  };
}
