// チャットタブの画面に並べる項目。エージェントごとのイベントをこの形に正規化する
export type Item =
  | { kind: 'user'; text: string }
  // id はエージェントが項目に付けた ID (差分を足す先を探すのに使う。無いエージェントもある)
  | { kind: 'text'; id?: string; text: string; streaming: boolean }
  | { kind: 'thinking'; id?: string; text: string; streaming: boolean }
  | { kind: 'tool_use'; toolUseId: string; name: string; input: Record<string, unknown>; result: string | null; isError: boolean }
  // suggestions は「今後は聞かない」として保存できるルール (エージェントが提案した時だけ。無ければ項目ごと無い)
  | { kind: 'permission'; requestId: string | number; toolName: string; description: string; input: Record<string, unknown>; decision: PermissionDecision | null; suggestions?: PermissionSuggestion[] }
  // エージェントが利用者に選択肢を示して尋ねる (Claude の AskUserQuestion)。answers は答えた後の、質問文 → 答え
  | { kind: 'question'; requestId: string | number; input: Record<string, unknown>; title: string; questions: Question[]; decision: QuestionDecision | null; answers: Record<string, string> }
  // at はターンが終わった時刻 (ミリ秒)。再生した過去の出力では分からないので null
  | { kind: 'result'; summary: string; at: number | null; finalText?: string }
  | { kind: 'note'; text: string; level: NoteLevel }
  // アプリの側で行ったコマンド (ChatProtocol.runCommand) と、その結果の Markdown。output は終わるまで null。
  // 利用者のメッセージ (user) と違い、ターンの区切りにならない (応答の途中に送られても、ストリーミング中の項目を切らない)
  | { kind: 'command'; id: string; command: string; output: string | null };

// cancelled は、エージェントが要求を取り下げた (Claude の control_cancel_request。Remote Control で別の端末から答えた時など)
export type PermissionDecision = 'allow' | 'deny' | 'cancelled';
export type PermissionItem = Extract<Item, { kind: 'permission' }>;
// 許可と一緒に保存できるルールの組。利用者が選ぶ前に、画面は rules を省略せずに全部見せる。
// 保存先は作業ディレクトリのリポジトリの設定 (Claude の .claude/settings.local.json) だけ
export type PermissionSuggestion = {
  // content が無いルールは、そのツールの全部を許す
  rules: { toolName: string; content?: string }[];
};
export type QuestionDecision = 'answered' | 'declined' | 'cancelled';
export type QuestionItem = Extract<Item, { kind: 'question' }>;

// 質問 1 つ。choice は選択肢から選ぶ (自由記述もできる)。text / number は入力欄だけ
export type Question = {
  question: string;
  header: string;
  // 質問の下に出す補助の 1 行
  description: string;
  kind: 'choice' | 'text' | 'number';
  options: QuestionOption[];
  multiSelect: boolean;
  placeholder: string;
  min: number | null;
  max: number | null;
  step: number | null;
  unit: string;
};
export type QuestionOption = { label: string; description: string };
// 1 問の答えの入力途中 (画面の状態)。selected は選んだ選択肢の label、text は自由記述 (text / number の質問はこちらだけ)
// aside は、単一選択で自由記述を書いた後に選択肢を押した時に退避した文字 (答えには入れない。text とは同時に持たない)
export type QuestionDraft = { selected: string[]; text: string; aside: string };
export type NoteLevel = 'info' | 'error';

// ヘッダーの下に出す、セッションの情報
export type SessionInfo = { sessionId: string; model: string; detail: string };

export type ModelChoice = { value: string; label: string };

// 入力欄で補完するスラッシュコマンド (name に先頭の / は付かない)
export type SlashCommand = { name: string; description: string; argumentHint: string };

// 続きから始められる過去のセッション。updatedAt は秒 (分からなければ null)
export type SessionSummary = { id: string; title: string; updatedAt: number | null };

// プロトコルを作る時に渡すもの
export type ProtocolOptions = {
  // 続きから始めるセッションの ID。新しく始める時は null
  resume: string | null;
  // 続きから始めた時に、過去の会話を画面に並べるか。プロセスを起動し直しても画面の項目を残すアプリは false にする
  replayHistory?: boolean;
  // Codex で、過去のターンを数で切らずに全部並べる。Claude の記録をどこまで読むかは、readClaudeSessions を渡すアプリが決める
  fullHistory?: boolean;
  // Codex の initialize で名乗るクライアント (既定は Beckwell)
  clientInfo?: { name: string; title: string; version: string };
  // Codex の thread/start と thread/resume に足すパラメーター (サンドボックス、承認の方針、指示、モデル)。
  // 無ければ、相手の ~/.codex/config.toml の既定に従う
  threadParams?: Record<string, unknown>;
  // Codex で、ツールを持つ MCP サーバーが残っていればスレッドを始めない (MCP のツールはサンドボックスの外で動く)
  requireNoMcpTools?: boolean;
  // requireNoMcpTools で断った時の文面 (アプリの設定の名前を案内する時に使う)
  mcpToolsRemainMessage?(servers: string[]): string;
  // Claude Code がディスクに残したセッションの記録を読む。sessionId が null なら一覧、あればその会話
  readClaudeSessions(sessionId: string | null): Promise<string>;
  // 永続セッション (Claude だけ)。繋いだ直後に、それまでの出力が再生される
  persistent?: boolean;
  // 起動の引数でモデルを渡せないエージェント (ACP) が、セッションを始めた後に切り替えるモデル
  model?: string | null;
  // アプリが用意するツール (Claude と Codex)。エージェントが呼ぶと、アプリの中で call が実行される (host-tools.ts)
  hostTools?: HostTools;
};

// アプリが用意するツール 1 つ。inputSchema は JSON Schema (type: "object")
export type HostToolSpec = { name: string; description: string; inputSchema: Record<string, unknown> };
// ツールの結果。image の data は base64 (data URL ではない)
export type HostToolContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
export type HostToolResult = { content: HostToolContent[]; isError?: boolean };
export type HostTools = {
  // Claude では MCP サーバーの名前 (ツールは mcp__<name>__<tool> になる。起動の引数 `--mcp-config` に
  // claudeMcpConfig(name) を渡す)、Codex ではツールの名前空間。英数字と _ - だけにする
  name: string;
  // ツール全体の説明 (エージェントに見せる)
  description: string;
  version?: string;
  tools: HostToolSpec[];
  // ツールを実行する。投げた例外は、エージェントに見えるエラーの結果になる
  call(tool: string, args: Record<string, unknown>): Promise<HostToolResult>;
};

// ChatTab がプロトコルに渡す、画面と子プロセスへの口
export type ChatHost = {
  // 現在のセッションの項目 (Svelte の $state。見つけた項目を書き換えれば画面に反映される)
  readonly items: Item[];
  push(item: Item): void;
  note(text: string, level?: NoteLevel): void;
  scrollToBottom(): void;
  // JSON 1 行を子プロセスの stdin に書く。届かなければ false (理由は note 済み)
  write(payload: unknown): Promise<boolean>;
  // 応答待ちの間は送信できない
  setBusy(busy: boolean): void;
  // send で送ったメッセージをエージェントが受け取った (Claude: stdin に書けた。Codex: turn/start が通った。
  // fm: 正常に終わった)。これより後に終わったターンを、アプリは送り直さない
  turnStarted?(): void;
  // メッセージを受け付けられる状態になったか
  setReady(ready: boolean): void;
  setSession(session: SessionInfo | null): void;
  // 利用枠の表示 (例: "5h 25% · 7d 43%")
  setUsage(usage: string | null): void;
  // 利用枠の使用率 (Claude / Codex)。届くたびに、分かっている枠の全体を渡す。setUsage も今までどおり呼ぶ
  setRateLimits?(windows: RateLimitWindow[]): void;
  // 会話のコンテキストの使用量。古くなった時 (/clear、compact、モデルの変更) と、分からない時は null。
  // これがあれば、Claude では使用量を尋ねる要求 (get_context_usage) を送り、ACP では setUsage の文字列にコンテキストを含めない
  setContextUsage?(usage: ContextUsage | null): void;
  // エージェントが報告した作業ディレクトリ
  setWorkingDirectory(cwd: string): void;
  // エージェントが報告した、使えるスラッシュコマンドとモデル
  setCommands(commands: SlashCommand[]): void;
  setModels(models: ModelChoice[]): void;
  // エージェントが会話を始め直した時に呼ぶ。画面の項目とセッションの情報を消す
  clear(): void;
  // 同じセッションの続きとしてプロセスを起動し直す。中止しても止まらなかったツールのコマンドを、
  // プロセスごと終わらせるのに使う (Codex)。note は起動し直した後の画面に出す
  restart(note: string): void;
  // 中止の要求をエージェントが断った時に呼ぶ。理由を出し、Stop を押し直せる状態に戻す
  interruptFailed(message: string): void;
  // セッションを始められなかった時に呼ぶ (理由は note 済み)。この後 ready にはならないので、アプリは
  // 「起動中」の表示をやめ、溜めた指示を送らない。プロセスは残っているので、アプリが止める (Codex)
  startFailed?(): void;
  // 以下は runCommand を使うアプリだけが持つ (Claude)
  // Remote Control の状態。切れている時は null。state は Claude Code の bridge_state (ready / connected / failed など)
  setRemoteControl?(remoteControl: RemoteControlState | null): void;
  // 権限のモード (default / auto / plan / acceptEdits など)。分からない時は null
  setPermissionMode?(mode: string | null): void;
  // /sandbox on / off。設定は Claude Code の外 (設定ファイル) でしか変えられないので、アプリに任せる。
  // 無ければ、変える方法を案内するだけ。プロトコルは完了を待たない (待つと後続のコマンドが止まる) ので、
  // runCommand の ok はこの成否を含まない。断った時と失敗した時に溜めた指示を送らないのは、アプリの役目
  setSandbox?(enabled: boolean): Promise<void>;
  // バックグラウンドで動いているタスクの一覧 (Claude)。変わるたびに全体を渡す。ターンが終わった後も動き続け、
  // 終わると Claude Code が自分から次のターンを始める
  setBackgroundTasks?(tasks: BackgroundTask[]): void;
};

// 利用枠 1 つ。label は "5h" "7d" など。resetsAt は UNIX 時刻 (秒)。usedPercent は丸めていない値
export type RateLimitWindow = { label: string; usedPercent: number; resetsAt: number | null; durationMinutes: number | null };

// windowTokens はエージェントが報告した上限 (Claude では、自動 compact の枠があればその大きさ)
export type ContextUsage = { usedTokens: number; windowTokens: number };

// 上限や使用量が届いていない時は null (推測の上限で割合を出さない)
export function contextUsage(usedTokens: unknown, windowTokens: unknown): ContextUsage | null {
  const valid = typeof usedTokens === 'number' && Number.isFinite(usedTokens) && usedTokens >= 0 && typeof windowTokens === 'number' && Number.isFinite(windowTokens) && windowTokens > 0;
  return valid ? { usedTokens, windowTokens } : null;
}

export type RemoteControlState = { state: string; url: string | null };

// バックグラウンドで動いているタスク (Claude Code の run_in_background の Bash やサブエージェントなど)。
// type は Claude Code の task_type (local_bash / local_agent など、知らない値もそのまま)。startedAt はミリ秒 (分からなければ null)
export type BackgroundTask = { id: string; type: string; description: string; startedAt: number | null };

// エージェントごとの通信の解釈
export type ChatProtocol = {
  // 子プロセスが起動した直後に呼ばれる。続きから始める時は、それまでの会話を画面に並べる。
  // cwd は起動したディレクトリ (リモートで指定が無い時は null)。セッションを始める要求に要るエージェント (ACP) が使う
  start(context?: { cwd: string | null }): void;
  // 起動したディレクトリで続きから始められる、過去のセッション (新しい順)。ready になってから呼ぶ
  listSessions(): Promise<SessionSummary[]>;
  // 子プロセスが stdout に書いた JSON 1 行ぶん
  handleMessage(message: any): void;
  // 利用者のメッセージを送る (画面への追加と busy の設定は ChatTab が済ませている)
  send(text: string, options?: { cwd?: string }): Promise<void>;
  // 会話を起動し直さずに、次のターンから作業ディレクトリを変えられるか (send の cwd)
  supportsWorkingDirectory?: boolean;
  // suggestion は item.suggestions のうち、利用者が選んだもの。渡すと許可した上でルールを保存させる (allow の時だけ。対応しないエージェントは無視する)
  respondPermission(item: PermissionItem, decision: PermissionDecision, suggestion?: PermissionSuggestion): Promise<void>;
  // 質問に答える (answers は質問文 → 答え)。null は答えずに断る。質問の項目を出すエージェントだけが持つ
  answerQuestion?(item: QuestionItem, answers: Record<string, string> | null): Promise<void>;
  // 起動したままモデルを切り替える (できないエージェントには無い)。空文字は既定のモデル
  setModel?(model: string): Promise<void>;
  // エージェントに送らずにアプリの側で行うスラッシュコマンド (補完に足す)
  hostCommands?: SlashCommand[];
  // text がそのコマンドなら行って結果を返す (busy にはしない。応答の途中でも行える)。
  // コマンドと結果は command の項目として並べる (利用者のメッセージの項目は作らない)。そうでなければ何もせず null
  // 結果の ok は、コマンドが失敗した (エージェントが断った、時間切れ、使い方の誤り) 時に false
  // (/sandbox on / off の切り替えそのものは setSandbox に任せるので含まない)。
  // アプリは、コマンドを待つ間に溜めた指示を、失敗したら自動では送らない (/plan に失敗したのに、plan のつもりの指示を前のモードで送らない)
  runCommand?(text: string): Promise<{ ok: boolean } | null>;
  // 応答の途中のターンを中止する。プロセスは残し、続けてメッセージを送れる状態に戻す。
  // ターンの終わりが届くと busy が解ける。要求を送れなかった時は false
  interrupt(): Promise<boolean>;
};

// 中止したターンの、途中の項目を閉じる (ストリーミング中の表示と、結果の無いツールを実行中のまま残さない)
let generatedIdSerial = 0;
// プロトコルが自分で振る項目の ID の頭。画面が項目を残したまま作り直したプロトコルが、前の項目と同じ ID を振らないようにする
export function generatedIdPrefix(): string {
  return `${Date.now().toString(36)}.${++generatedIdSerial}`;
}

export function finishInterruptedTurn(host: ChatHost): void {
  for (let i = host.items.length - 1; i >= 0; i--) {
    const item = host.items[i];
    if (item.kind === 'user') break;
    if ((item.kind === 'text' || item.kind === 'thinking') && item.streaming) item.streaming = false;
    if (item.kind === 'tool_use' && item.result === null) {
      item.result = '(interrupted)';
      item.isError = true;
    }
  }
}

export function stringifyContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => (c?.type === 'text' ? c.text : `[${c?.type ?? 'unknown'}]`)).join('\n');
  }
  return JSON.stringify(content, null, 2);
}
