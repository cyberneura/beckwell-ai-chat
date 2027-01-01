// Claude Code の stream-json (`claude -p --input-format stream-json --output-format stream-json`) の解釈
import { handleMcpMessage } from './host-tools.ts';
import {
  CLAUDE_HOST_COMMANDS,
  OFF_WORDS,
  ON_WORDS,
  formatPermissionRules,
  formatRemoteControl,
  formatSandbox,
  formatStatus,
  httpsUrl,
  codeSpan,
  parseHostCommand,
  type HostCommand,
} from './claude-commands.ts';
import { parseHistory, parseOmitted, parseSessionList, userText } from './claude-sessions.ts';
import { parseQuestions } from './questions.ts';
import { contextUsage, finishInterruptedTurn, stringifyContent, type BackgroundTask, type ChatHost, type ChatProtocol, type PermissionDecision, type PermissionItem, type PermissionSuggestion, type ProtocolOptions, type QuestionItem } from './types.ts';

// 自分が送る control_request の ID
const INITIALIZE_REQUEST_ID = 'initialize';
const SET_MODEL_REQUEST_PREFIX = 'set-model-';
const INTERRUPT_REQUEST_PREFIX = 'interrupt-';
// コマンドの control_request。Remote Control の 2 つは、永続セッションの再生で届いた応答からも状態を戻せるよう、ID で見分ける
const COMMAND_REQUEST_PREFIX = 'command-';
const REMOTE_CONTROL_ON_PREFIX = 'command-rc-on-';
const REMOTE_CONTROL_OFF_PREFIX = 'command-rc-off-';
// これを過ぎても応答が無ければ諦める (Remote Control の接続は 1 秒ほど)
export const COMMAND_TIMEOUT_MS = 60_000;

// task_updated の status のうち、タスクが終わったもの
const FINISHED_TASK_STATUSES = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled']);

export function parseBackgroundTask(task: any): BackgroundTask | null {
  if (typeof task?.task_id !== 'string' || !task.task_id) return null;
  return {
    id: task.task_id,
    type: typeof task.task_type === 'string' ? task.task_type : '',
    description: typeof task.description === 'string' ? task.description : '',
    startedAt: typeof task.start_time === 'number' && Number.isFinite(task.start_time) ? task.start_time : null,
  };
}

const LOCAL_COMMAND_OUTPUT = /^<local-command-stdout>([\s\S]*)<\/local-command-stdout>$/;

// 権限確認に付く提案のうち、リポジトリの設定 (localSettings) に許可のルールを足すもの。モードの変更やほかの保存先は出さない。
// 読めない形のものは捨てる (画面に見せられないものを保存させない)
function permissionSuggestions(request: any): PermissionSuggestion[] {
  // 管理者が allowManagedPermissionRulesOnly を設定している印。足したルールは効かないので出さない (Claude Code 2.1.357 で確かめた)
  if (request.managed_rules_only) return [];
  if (!Array.isArray(request.permission_suggestions)) return [];
  const suggestions: PermissionSuggestion[] = [];
  for (const update of request.permission_suggestions) {
    if (update?.type !== 'addRules' || update.behavior !== 'allow' || update.destination !== 'localSettings') continue;
    if (!Array.isArray(update.rules) || update.rules.length === 0) continue;
    const readable = update.rules.every(
      (rule: any) =>
        typeof rule?.toolName === 'string' && rule.toolName !== '' && (rule.ruleContent === undefined || typeof rule.ruleContent === 'string'),
    );
    if (!readable) continue;
    suggestions.push({
      rules: update.rules.map((rule: any) => ({ toolName: rule.toolName, ...(rule.ruleContent === undefined ? {} : { content: rule.ruleContent }) })),
    });
  }
  return suggestions;
}

// 送るのは画面に見せたルールだけ。受け取った提案をそのまま返すと、読んでいない項目まで許してしまう
function permissionUpdate(suggestion: PermissionSuggestion) {
  return {
    type: 'addRules',
    rules: suggestion.rules.map((rule) => ({ toolName: rule.toolName, ...(rule.content === undefined ? {} : { ruleContent: rule.content }) })),
    behavior: 'allow',
    destination: 'localSettings',
  };
}

export function createClaudeProtocol(host: ChatHost, options: ProtocolOptions): ChatProtocol {
  let nextSetModelId = 1;
  let nextInterruptId = 1;
  // 中止を求めた後、ターンの終わり (result) を待っている間。届いた result をエラーとして出さない
  let interrupting = false;
  // 永続セッションに繋いだ直後の、それまでの出力の再生の間 (beckwell_live が届くまで)。
  // 再生の中の利用者のメッセージは、画面にまだ無いので並べる (繋いでいる間に送ったものは ChatTab が並べ済み)
  let replaying = Boolean(options.persistent);
  let endReplay: () => void = () => {};
  const replayed = options.persistent ? new Promise<void>((resolve) => (endReplay = resolve)) : Promise.resolve();
  // 前の接続で返した control_response (request_id → response)。再生した権限確認のうち、答え済みのものを見分ける
  const answered = new Map<string, any>();
  // この接続で送り、写しがまだ返っていない利用者のメッセージ (送った順)。ChatTab が並べ済みなので、写しは並べない。
  // 写しと突き合わせるのは、切れる直前に送ったメッセージの写しが、再生の後に遅れて届くことがあるため (それは並べる)
  const awaitingEcho: string[] = [];
  // 返事 (result) をまだ受けていないターンの数 (永続セッションだけ)。切れる直前に送ったメッセージの result が遅れて届いた時に、
  // その後に送ったメッセージの応答中なのに busy を解かないように
  let outstanding = 0;
  // result の total_cost_usd は、このプロセスを起動してからの累計。ターンごとの額はその差で出す
  let costSoFar = 0;
  // 前の接続までに claude に渡した利用者のメッセージ (beckwell_sent) のうち、写しがまだ届いていないもの。
  // ターンは渡した行で数え、写しでは数えない (スラッシュコマンドは写しを返さないので、その応答中に切れると busy が戻らない)
  const sentBefore: string[] = [];
  // awaitingEcho の先頭のうち、result が届いていて、もう返事を待っていないものの数 (スラッシュコマンドは写しを返さないので、残り続ける)
  let answeredUnechoed = 0;
  // 最後に送った中止の要求の ID。押し直した後に届いた、前の要求の失敗は無視する
  let interruptRequestId: string | null = null;
  // バックグラウンドで動いているタスク (task_id → タスク)。background_tasks_changed が一覧そのものを送ってくるので、
  // 届いたら丸ごと置き換える。task_started / task_notification は、その一覧を送らない版のために足し引きする
  const backgroundTasks = new Map<string, BackgroundTask>();
  // 永続セッションの再生の間は知らせず、終わり (beckwell_live) で最後の状態を知らせる。途中で切れた時に、
  // 再生の途中 (とっくに終わったタスクが動いていた時点) の一覧を、アプリが残しておいた今の一覧と入れ替えないように
  const publishBackgroundTasks = () => {
    if (!replaying) host.setBackgroundTasks?.([...backgroundTasks.values()]);
  };
  // コマンドの control_request の、応答を待っているもの (request_id → 応答を受け取る関数)
  const pendingCommands = new Map<string, (response: any) => void>();
  // 永続セッションでは、前の接続の応答が再生されるので、ID は接続をまたいで重ならないようにする
  const commandIdBase = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  let nextCommandId = 1;
  let remoteControl: { state: string; url: string | null } | null = null;
  let permissionMode: string | null = null;
  // /plan の前のモード。/plan off で戻す
  let modeBeforePlan: string | null = null;
  // 前のコマンド。コマンドは 1 つずつ行う (Claude Code は前の要求の完了を待たずに次を処理するので、
  // /rc の直後の /rc off が先に済んでから接続が成立する、/plan の応答の前の /plan off を捨てる、といったことが起きる)
  let commandChain: Promise<unknown> = Promise.resolve();
  let nextCommandItemId = 1;
  // 取り下げられた権限確認・質問の request_id
  const cancelledRequests = new Set<string>();

  function setRemoteControl(value: { state: string; url: string | null } | null) {
    remoteControl = value;
    host.setRemoteControl?.(value);
  }

  function setPermissionMode(mode: unknown) {
    if (typeof mode !== 'string' || !mode || mode === permissionMode) return;
    permissionMode = mode;
    host.setPermissionMode?.(mode);
  }

  // control_request を送り、応答 (control_response の response) を待つ。送れなかった時と時間切れは error の形で返す
  function request(prefix: string, body: Record<string, unknown>): Promise<any> {
    const requestId = `${prefix}${commandIdBase}-${nextCommandId++}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pendingCommands.delete(requestId)) resolve({ subtype: 'error', error: 'No response from Claude Code' });
      }, COMMAND_TIMEOUT_MS);
      pendingCommands.set(requestId, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
      host.write({ type: 'control_request', request_id: requestId, request: body }).then((written) => {
        if (written || !pendingCommands.delete(requestId)) return;
        clearTimeout(timer);
        resolve({ subtype: 'error', error: 'Could not send the request' });
      });
    });
  }

  // 最後に届いた、コンテキストの上限。ターンの途中は、これと応答の使用量から出す
  let contextWindow: number | null = null;
  // 尋ね直した後や /clear の後に届いた、古い応答を捨てるための番号
  let contextRequest = 0;
  // 返事を待っているか、断られた。応答が届くたびに尋ね直さない (次はターンの終わりに尋ねる)
  let contextAsked = false;

  // コンテキストの使用量を Claude Code に尋ねる。summary はトークンを数える API を呼ばない。応えない古い版では何も出さない
  async function refreshContextUsage() {
    if (!host.setContextUsage || replaying) return;
    const serial = ++contextRequest;
    contextAsked = true;
    const response = await request(COMMAND_REQUEST_PREFIX, { subtype: 'get_context_usage', detail: 'summary' });
    if (serial !== contextRequest) return;
    const usage = response?.subtype === 'success' ? contextUsage(response.response?.totalTokens, response.response?.maxTokens) : null;
    contextWindow = usage?.windowTokens ?? null;
    host.setContextUsage(usage);
  }

  function forgetContextUsage() {
    contextRequest++;
    contextWindow = null;
    host.setContextUsage?.(null);
  }

  // メインの会話の応答だけを見る (サブエージェントの応答には parent_tool_use_id が付く)
  function trackContextUsage(event: any) {
    if (!host.setContextUsage || replaying || event.parent_tool_use_id) return;
    const usage = event.message?.usage;
    const used = (usage?.input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0);
    // Claude Code が自分で作った応答 (/context など) の使用量は 0
    if (!used) return;
    if (contextWindow === null) {
      if (!contextAsked) void refreshContextUsage();
    } else {
      // この応答より前に尋ねたものの返事は、もう古い
      contextRequest++;
      host.setContextUsage(contextUsage(used, contextWindow));
    }
  }

  // 今行っているコマンドが失敗したか (コマンドは 1 つずつ行うので、1 つの変数でよい)
  let commandFailed = false;

  // 応答がエラーなら注記を出して null
  function successBody(response: any, what: string): any | null {
    if (response?.subtype === 'success') return response.response ?? {};
    commandFailed = true;
    host.note(`${what}: ${stringifyContent(response?.error ?? 'error')}`, 'error');
    return null;
  }

  function failed(output: string): string {
    commandFailed = true;
    return output;
  }

  // 各コマンドは、結果の Markdown を返す (何も出さない時は空文字。失敗は注記を出して空文字)
  async function remoteControlCommand(args: string): Promise<string> {
    if (OFF_WORDS.has(args.toLowerCase())) {
      const body = successBody(await request(REMOTE_CONTROL_OFF_PREFIX, { subtype: 'remote_control', enabled: false }), 'Could not disconnect Remote Control');
      return body ? 'Remote Control disconnected.' : '';
    }
    // 繋がっている時に名前なしで送られたら、繋ぎ直さずに URL を出す
    if (remoteControl?.url && !args) return formatRemoteControl({ session_url: remoteControl.url }, true);
    // 応答の前から繋いでいるものとして知らせる (アプリが、応答を待つ間に閉じたタブの永続セッションを未使用として終わらせないように)
    const before = remoteControl;
    setRemoteControl({ state: before?.state ?? 'connecting', url: before?.url ?? null });
    const body = successBody(
      await request(REMOTE_CONTROL_ON_PREFIX, { subtype: 'remote_control', enabled: true, ...(args ? { name: args } : {}) }),
      'Could not start Remote Control',
    );
    if (!body) setRemoteControl(before);
    return body ? formatRemoteControl(body, false) : '';
  }

  async function sandboxCommand(args: string): Promise<string> {
    const word = args.toLowerCase();
    if (ON_WORDS.has(word) || OFF_WORDS.has(word)) {
      if (!host.setSandbox) return failed('Change the sandbox with `/sandbox` in the terminal.');
      // 起動し直すまで待たない (待つと、その間の後続のコマンドが全部止まる)。結果と失敗はアプリが出す
      void host.setSandbox(ON_WORDS.has(word)).catch(() => {});
      return '';
    }
    if (args) return failed('Usage: `/sandbox [on|off]`');
    const body = successBody(await request(COMMAND_REQUEST_PREFIX, { subtype: 'get_sandbox_dialog' }), 'Could not read the sandbox settings');
    return body ? formatSandbox(body, Boolean(host.setSandbox)) : '';
  }

  async function planCommand(args: string): Promise<string> {
    const off = OFF_WORDS.has(args.toLowerCase());
    if (args && !off) return failed('Usage: `/plan [off]`');
    if (off ? permissionMode !== 'plan' : permissionMode === 'plan') return off ? 'Not in plan mode.' : 'Already in plan mode.';
    const mode = off ? modeBeforePlan || 'default' : 'plan';
    const previous = permissionMode;
    const body = successBody(await request(COMMAND_REQUEST_PREFIX, { subtype: 'set_permission_mode', mode }), 'Could not change the permission mode');
    if (!body) return '';
    if (!off) modeBeforePlan = previous;
    setPermissionMode(body.mode ?? mode);
    return off ? `Left plan mode (${codeSpan(permissionMode ?? mode)}).` : 'Plan mode on. Send `/plan off` to leave it.';
  }

  async function runHostCommand(command: HostCommand): Promise<string> {
    switch (command.name) {
      case 'remote-control':
        return remoteControlCommand(command.args);
      case 'sandbox':
        return sandboxCommand(command.args);
      case 'plan':
        return planCommand(command.args);
      case 'status': {
        const body = successBody(await request(COMMAND_REQUEST_PREFIX, { subtype: 'get_status' }), 'Could not read the status');
        return body ? formatStatus(body) : '';
      }
      case 'permissions': {
        const body = successBody(await request(COMMAND_REQUEST_PREFIX, { subtype: 'list_permission_rules' }), 'Could not read the permission rules');
        return body ? formatPermissionRules(body, permissionMode) : '';
      }
    }
  }

  // 現在のターンのストリーミング中の項目。差分は最後のブロックに足し、
  // 最終的な assistant メッセージは最初の未確定ブロックから順に確定させる
  function streamingItem(kind: 'text' | 'thinking', which: 'first' | 'last') {
    let found = null;
    for (let i = host.items.length - 1; i >= 0; i--) {
      const item = host.items[i];
      if (item.kind === 'user') break;
      if (item.kind === kind && item.streaming) {
        found = item;
        if (which === 'last') break;
      }
    }
    return found;
  }

  function handleStreamEvent(event: any) {
    if (event.type === 'content_block_start') {
      const type = event.content_block?.type;
      if (type === 'text' || type === 'thinking') {
        host.push({ kind: type, text: '', streaming: true });
      }
    } else if (event.type === 'content_block_delta') {
      const delta = event.delta;
      if (delta?.type === 'text_delta') {
        const target = streamingItem('text', 'last');
        if (target) target.text += delta.text;
        else host.push({ kind: 'text', text: delta.text, streaming: true });
        host.scrollToBottom();
      } else if (delta?.type === 'thinking_delta') {
        const target = streamingItem('thinking', 'last');
        if (target) target.text += delta.thinking;
      }
    }
  }

  function handleAssistant(message: any) {
    for (const block of message.content ?? []) {
      if (block.type === 'text' || block.type === 'thinking') {
        const text = block.type === 'text' ? block.text : block.thinking;
        const target = streamingItem(block.type, 'first');
        if (target) {
          target.text = text;
          target.streaming = false;
        } else if (text) {
          host.push({ kind: block.type, text, streaming: false });
        }
      } else if (block.type === 'tool_use') {
        host.push({
          kind: 'tool_use',
          toolUseId: block.id,
          name: block.name,
          input: block.input ?? {},
          result: null,
          isError: false,
        });
      }
    }
  }

  function handleUser(message: any) {
    const content = message.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block.type !== 'tool_result') continue;
      const target = host.items.find((i) => i.kind === 'tool_use' && i.toolUseId === block.tool_use_id);
      if (target && target.kind === 'tool_use') {
        target.result = stringifyContent(block.content);
        target.isError = Boolean(block.is_error);
      }
    }
  }

  function handleControlRequest(event: any) {
    const request = event.request;
    const prior = answered.get(String(event.request_id));
    const allowed = prior?.subtype === 'success' && prior.response?.behavior === 'allow';
    if (request?.subtype === 'can_use_tool') {
      const input = request.input ?? {};
      // 利用者への質問も権限確認の形で届く。答えは updatedInput の answers で返す
      const questions = request.tool_name === 'AskUserQuestion' ? parseQuestions(input) : null;
      if (questions) {
        host.push({
          kind: 'question',
          requestId: event.request_id,
          input,
          title: typeof input.title === 'string' ? input.title : '',
          questions,
          decision: prior ? (allowed ? 'answered' : 'declined') : null,
          answers: (allowed && prior.response.updatedInput?.answers) || {},
        });
        return;
      }
      const suggestions = permissionSuggestions(request);
      host.push({
        kind: 'permission',
        requestId: event.request_id,
        toolName: request.tool_name,
        description: request.description ?? '',
        input,
        decision: prior ? (allowed ? 'allow' : 'deny') : null,
        ...(suggestions.length > 0 ? { suggestions } : {}),
      });
      return;
    }
    // 前の接続で応答を返し済み
    if (prior) return;
    // アプリのツール (hostTools) への MCP の JSON-RPC。応答は mcp_response に入れて返す
    // (通知にも control_response は要る。Claude Code は要求ごとに応答を待つ)
    const hostTools = options.hostTools;
    if (request?.subtype === 'mcp_message' && hostTools && request.server_name === hostTools.name) {
      handleMcpMessage(hostTools, request.message).then((reply) => {
        host.write({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: event.request_id,
            response: { mcp_response: reply ?? { jsonrpc: '2.0', result: {}, id: 0 } },
          },
        });
      });
      return;
    }
    // 未対応のリクエストは応答しないと Claude Code が待ち続けるので、エラーで返す
    host.write({
      type: 'control_response',
      response: { subtype: 'error', request_id: event.request_id, error: `Unsupported request: ${request?.subtype}` },
    });
    host.note(`Unsupported control_request: ${request?.subtype}`, 'error');
  }

  function handleControlResponse(response: any) {
    const requestId = String(response?.request_id ?? '');
    if (requestId.startsWith(COMMAND_REQUEST_PREFIX)) {
      // Remote Control の状態は、再生された前の接続の応答からも戻す (claude は繋いだまま動いている)。
      // この接続で時間切れにした要求の、遅れて届いた応答では変えない (その後の /rc off で切った状態を覆さない)
      // 前の接続 (永続セッション) の要求の応答は、再生の後に届いても反映する (ID の基数が違う)
      const current = pendingCommands.has(requestId) || replaying || !requestId.includes(commandIdBase);
      if (!current) {
        // 何もしない
      } else if (response.subtype === 'success' && requestId.startsWith(REMOTE_CONTROL_ON_PREFIX)) {
        setRemoteControl({ state: remoteControl?.state ?? 'connected', url: httpsUrl(response.response?.session_url) });
      } else if (response.subtype === 'success' && requestId.startsWith(REMOTE_CONTROL_OFF_PREFIX)) {
        setRemoteControl(null);
      }
      const resolve = pendingCommands.get(requestId);
      if (resolve) {
        pendingCommands.delete(requestId);
        resolve(response);
      }
      return;
    }
    if (requestId.startsWith(INTERRUPT_REQUEST_PREFIX)) {
      if (response.subtype === 'error' && requestId === interruptRequestId) {
        interrupting = false;
        interruptRequestId = null;
        host.interruptFailed(`Could not stop the response: ${stringifyContent(response.error)}`);
      }
      return;
    }
    if (requestId.startsWith(SET_MODEL_REQUEST_PREFIX)) {
      if (response.subtype === 'error') host.note(`Could not change the model: ${stringifyContent(response.error)}`, 'error');
      else if (!replaying) {
        // モデルごとに上限が違う
        forgetContextUsage();
        void refreshContextUsage();
      }
      return;
    }
    // initialize に応えない古い Claude Code では、補完とモデルの一覧が出ないだけにする
    if (requestId !== INITIALIZE_REQUEST_ID || response.subtype !== 'success') return;
    const result = response.response ?? {};
    host.setCommands(
      (result.commands ?? [])
        .filter((command: any) => typeof command?.name === 'string' && command.name)
        .map((command: any) => ({
          name: command.name,
          description: String(command.description ?? ''),
          argumentHint: String(command.argumentHint ?? ''),
        })),
    );
    host.setModels(
      (result.models ?? [])
        // default は、モデルの選択欄の「default model」(指定なし) にあたる
        .filter((model: any) => typeof model?.value === 'string' && model.value && model.value !== 'default')
        .map((model: any) => ({ value: model.value, label: String(model.displayName ?? model.value) })),
    );
    setPermissionMode(result.current_permission_mode);
  }

  // bridge_state: Remote Control の接続の状態 (ready → connected。failed / policy_disabled は繋がっていない)
  function handleBridgeState(event: any) {
    const state = typeof event.state === 'string' ? event.state : '';
    if (!state) return;
    if (state === 'failed' || state === 'policy_disabled') {
      setRemoteControl(null);
      host.note(`Remote Control ${state === 'failed' ? 'failed' : 'is disabled by policy'}${event.detail ? `: ${stringifyContent(event.detail)}` : ''}`, 'error');
      return;
    }
    setRemoteControl({ state, url: remoteControl?.url ?? null });
  }

  // 続きから始めるセッションの、それまでの会話を画面に並べる (stream-json は過去の会話を送ってこない)
  async function showHistory(sessionId: string) {
    try {
      const output = await options.readClaudeSessions(sessionId);
      const entries = parseHistory(output);
      const omitted = parseOmitted(output);
      if (omitted.earlier > 0) host.note(`(${omitted.earlier} earlier entries are not shown)`);
      if (omitted.tooLong > 0) host.note(`(${omitted.tooLong} entries are too long to show)`);
      for (const entry of entries) {
        if (entry.type === 'assistant') {
          handleAssistant(entry.message);
        } else if (entry.type === 'compacted') {
          host.note('(context compacted)');
        } else {
          const text = userText(entry.message.content);
          if (text) host.push({ kind: 'user', text });
          handleUser(entry.message);
        }
      }
      // 結果が記録に無いツール (中断されたもの、長すぎて読まなかったもの) を、実行中に見せない
      for (const item of host.items) {
        if (item.kind === 'tool_use' && item.result === null) item.result = '(no result in the session record)';
      }
      host.note(`resumed session ${sessionId}`);
    } catch (e) {
      host.note(`Could not read the session record: ${e}`, 'error');
    }
  }

  return {
    // stream-json は起動直後からメッセージを受け付ける (init イベントは最初のメッセージの後に届く)
    async start() {
      // 使えるスラッシュコマンドとモデルを尋ねる。最初のメッセージより先に届くよう、書き終えてから ready にする
      if (!(await host.write({ type: 'control_request', request_id: INITIALIZE_REQUEST_ID, request: { subtype: 'initialize' } }))) return;
      // 過去の会話を並べ終えるまで送信させない (途中で送ると、新しいメッセージの後ろに過去の会話が並ぶ)
      if (options.resume) await showHistory(options.resume);
      // 永続セッションは、それまでの出力を並べ終えてから送らせる (busy かどうかも再生の最後で決まる)
      await replayed;
      host.setReady(true);
      // 新しい会話では、最初の応答が届いてから尋ねる
      if (options.resume || options.persistent) void refreshContextUsage();
    },

    async listSessions() {
      return parseSessionList(await options.readClaudeSessions(null));
    },

    hostCommands: CLAUDE_HOST_COMMANDS,

    async runCommand(text: string) {
      const command = parseHostCommand(text);
      if (!command) return null;
      const id = `${commandIdBase}-${nextCommandItemId++}`;
      host.push({ kind: 'command', id, command: text.trim(), output: null });
      host.scrollToBottom();
      let output = '';
      let ok = false;
      const run = commandChain.then(async () => {
        commandFailed = false;
        const result = await runHostCommand(command);
        ok = !commandFailed;
        return result;
      });
      commandChain = run.catch(() => {});
      try {
        output = await run;
      } finally {
        const item = host.items.find((i) => i.kind === 'command' && i.id === id);
        if (item?.kind === 'command') item.output = output;
        host.scrollToBottom();
      }
      return { ok };
    },

    handleMessage(event: any) {
      switch (event.type) {
        case 'system':
          if (event.subtype === 'init') {
            host.setSession({
              sessionId: event.session_id,
              model: event.model ?? '',
              detail: `${event.tools?.length ?? 0} tools`,
            });
            if (event.cwd) host.setWorkingDirectory(event.cwd);
            setPermissionMode(event.permissionMode);
          } else if (event.subtype === 'status') {
            setPermissionMode(event.permissionMode);
          } else if (event.subtype === 'compact_boundary') {
            forgetContextUsage();
            void refreshContextUsage();
          } else if (event.subtype === 'bridge_state') {
            handleBridgeState(event);
          } else if (event.subtype === 'background_tasks_changed' && Array.isArray(event.tasks)) {
            backgroundTasks.clear();
            for (const task of event.tasks.map(parseBackgroundTask)) if (task) backgroundTasks.set(task.id, task);
            publishBackgroundTasks();
          } else if (event.subtype === 'task_started' && event.is_backgrounded === true) {
            const task = parseBackgroundTask(event);
            // task_started には start_time が無い。一覧で先に届いていれば、そちらの時刻を残す。
            // 永続セッションの再生で届いたものは、いつ始まったか分からない
            if (task && !backgroundTasks.has(task.id)) {
              backgroundTasks.set(task.id, { ...task, startedAt: replaying ? null : Date.now() });
              publishBackgroundTasks();
            }
          } else if (
            (event.subtype === 'task_notification' || (event.subtype === 'task_updated' && FINISHED_TASK_STATUSES.has(event.patch?.status))) &&
            backgroundTasks.delete(String(event.task_id))
          ) {
            publishBackgroundTasks();
          }
          break;
        case 'stream_event':
          handleStreamEvent(event.event);
          break;
        case 'assistant':
          handleAssistant(event.message);
          trackContextUsage(event);
          break;
        case 'user': {
          // set_model などの結果は、利用者のメッセージの形で届く
          const output = typeof event.message?.content === 'string' ? event.message.content.match(LOCAL_COMMAND_OUTPUT) : null;
          if (output) {
            if (output[1].trim()) host.note(output[1].trim());
          } else if (options.persistent && typeof event.message?.content === 'string') {
            // --replay-user-messages が返した、利用者のメッセージ。返事 (result) がまだ無ければ、応答中のまま繋がる。
            // 写しを返さないメッセージ (スラッシュコマンドなど) もあり得るので、一致したものより前の送信は写しを待たない
            const content = event.message.content;
            const sent = replaying ? -1 : awaitingEcho.indexOf(content);
            if (sent >= 0) {
              awaitingEcho.splice(0, sent + 1);
              // 先に届いた result は、Claude が自分で始めたターンのものだった。このメッセージの応答はこれから始まる
              if (sent < answeredUnechoed) host.setBusy(++outstanding > 0);
              answeredUnechoed = Math.max(0, answeredUnechoed - sent - 1);
            } else {
              const text = userText(content);
              const earlier = sentBefore.indexOf(content);
              if (earlier >= 0) sentBefore.splice(0, earlier + 1);
              if (text) {
                host.push({ kind: 'user', text });
                if (earlier < 0) outstanding++;
                host.setBusy(outstanding > 0);
              }
            }
          } else {
            handleUser(event.message);
          }
          break;
        }
        // 永続セッションの中継が付けた行 (persistent_session.rs)。前の接続で送った control_response と利用者のメッセージ、再生の終わり
        case 'beckwell_sent': {
          const response = event.payload?.response;
          if (response?.request_id !== undefined) answered.set(String(response.request_id), response);
          const content = event.payload?.type === 'user' ? event.payload.message?.content : undefined;
          if (typeof content === 'string') {
            sentBefore.push(content);
            outstanding++;
          }
          break;
        }
        case 'beckwell_live':
          replaying = false;
          publishBackgroundTasks();
          host.setBusy(outstanding > 0);
          endReplay();
          break;
        case 'control_response':
          handleControlResponse(event.response);
          break;
        // /clear で会話が始め直された。この後の init イベントで新しいセッション ID が届く
        case 'conversation_reset':
          host.clear();
          forgetContextUsage();
          host.note('(conversation cleared)');
          break;
        case 'control_request':
          handleControlRequest(event);
          break;
        // 権限確認や質問を、エージェントが取り下げた (Remote Control で別の端末から答えた時など)。答えられないように閉じる
        case 'control_cancel_request': {
          const target = host.items.find(
            (item) => (item.kind === 'permission' || item.kind === 'question') && String(item.requestId) === String(event.request_id) && !item.decision,
          );
          if (target?.kind === 'permission' || target?.kind === 'question') target.decision = 'cancelled';
          // 返事を書いている途中に取り下げられた時は、書き込みに失敗しても返事待ちに戻さない
          cancelledRequests.add(String(event.request_id));
          break;
        }
        case 'rate_limit_event': {
          // 5 時間枠が無いアカウントには five_hour が届かない。届いた枠だけを出す (無い枠を 0% と出さない)
          const windows = event.rate_limit_info?.unifiedWindows;
          const part = (label: string, window: any) =>
            typeof window?.utilization === 'number' ? `${label} ${Math.round(window.utilization * 100)}%` : null;
          const parts = [part('5h', windows?.five_hour), part('7d', windows?.seven_day)].filter(Boolean);
          if (parts.length) host.setUsage(parts.join(' · '));
          const limits = ([['5h', windows?.five_hour, 300], ['7d', windows?.seven_day, 10080]] as const).flatMap(([label, window, durationMinutes]) =>
            typeof window?.utilization === 'number'
              ? [{ label, usedPercent: window.utilization * 100, resetsAt: typeof window.resetsAt === 'number' ? window.resetsAt : null, durationMinutes }]
              : [],
          );
          if (limits.length) host.setRateLimits?.(limits);
          break;
        }
        case 'result': {
          // 応答中に届いたメッセージは今のターンに入り、result は 1 回しか届かない (2.1.358 で確認)。
          // 写しが届いたものは読まれているので、この result より後に終わりを待つのは、写しがまだのものだけ
          outstanding = Math.max(0, Math.min(outstanding - 1, awaitingEcho.length - answeredUnechoed + sentBefore.length));
          if (outstanding === 0) {
            answeredUnechoed = awaitingEcho.length;
            sentBefore.length = 0;
          }
          host.setBusy(options.persistent ? outstanding > 0 : false);
          // 中止を求めたが、その前にターンが終わっていた時 (success) は中止扱いにしない
          const interrupted = interrupting && event.subtype !== 'success';
          interrupting = false;
          interruptRequestId = null;
          if (interrupted) finishInterruptedTurn(host);
          const seconds = ((event.duration_ms ?? event.duration_api_ms ?? 0) / 1000).toFixed(1);
          const total = event.total_cost_usd ?? costSoFar;
          const cost = Math.max(0, total - costSoFar).toFixed(2);
          costSoFar = total;
          host.push({
            kind: 'result',
            summary: `${event.subtype} · ${event.num_turns ?? 0} turns · ${seconds}s · $${cost}`,
            at: replaying ? null : Date.now(),
            finalText: event.subtype === 'success' && typeof event.result === 'string' ? event.result : undefined,
          });
          // 中止した時は error_during_execution で届く (result は空)。エラーではなく、中止したことを出す
          // 中止と同時に別のエラーで終わった時は、そのエラーも出す
          if (interrupted) {
            host.note('(interrupted)');
            if (event.is_error && event.result) {
              host.note(stringifyContent(event.result), 'error');
            }
          } else if (event.is_error) {
            host.note(stringifyContent(event.result ?? event.errors ?? 'error'), 'error');
          }
          void refreshContextUsage();
          break;
        }
      }
    },

    async send(text: string) {
      interrupting = false;
      interruptRequestId = null;
      if (options.persistent) {
        awaitingEcho.push(text);
        outstanding++;
      }
      const written = await host.write({ type: 'user', message: { role: 'user', content: text } });
      // 届かなかったメッセージには result が返らないので、ここで戻さないと以後送信できなくなる
      if (written) host.turnStarted?.();
      if (!written) {
        host.setBusy(false);
        const index = awaitingEcho.lastIndexOf(text);
        if (index >= 0) {
          awaitingEcho.splice(index, 1);
          answeredUnechoed = Math.min(answeredUnechoed, awaitingEcho.length);
          outstanding = Math.max(0, outstanding - 1);
        }
      }
    },

    // 実行中のツールのコマンドは Claude Code が止める (Bash の子プロセスも残らないことを確認済み)
    async interrupt() {
      interrupting = true;
      const requestId = `${INTERRUPT_REQUEST_PREFIX}${nextInterruptId++}`;
      interruptRequestId = requestId;
      const written = await host.write({ type: 'control_request', request_id: requestId, request: { subtype: 'interrupt' } });
      if (!written && interruptRequestId === requestId) {
        interrupting = false;
        interruptRequestId = null;
      }
      return written;
    },

    async setModel(model: string) {
      await host.write({
        type: 'control_request',
        request_id: `${SET_MODEL_REQUEST_PREFIX}${nextSetModelId++}`,
        request: { subtype: 'set_model', model: model || 'default' },
      });
    },

    async respondPermission(item: PermissionItem, decision: PermissionDecision, suggestion?: PermissionSuggestion) {
      // この要求で見せた提案だけを保存させる (ほかの要求の提案が渡されたら、1 回だけの許可にする)
      const chosen = JSON.stringify(suggestion);
      const offered = item.suggestions?.find((candidate) => JSON.stringify(candidate) === chosen);
      const response =
        decision === 'allow'
          ? { behavior: 'allow', updatedInput: item.input, ...(offered ? { updatedPermissions: [permissionUpdate(offered)] } : {}) }
          : { behavior: 'deny', message: 'The user denied this tool call.' };
      const written = await host.write({
        type: 'control_response',
        response: { subtype: 'success', request_id: item.requestId, response },
      });
      // 応答が届かないと Claude Code は待ち続けるので、もう一度押せるように戻す (取り下げられていれば閉じたまま)
      if (!written) item.decision = cancelledRequests.has(String(item.requestId)) ? 'cancelled' : null;
    },

    async answerQuestion(item: QuestionItem, answers: Record<string, string> | null) {
      const response = answers
        ? { behavior: 'allow', updatedInput: { ...item.input, answers } }
        : { behavior: 'deny', message: 'The user declined to answer.' };
      const written = await host.write({
        type: 'control_response',
        response: { subtype: 'success', request_id: item.requestId, response },
      });
      if (!written) item.decision = cancelledRequests.has(String(item.requestId)) ? 'cancelled' : null;
    },
  };
}
