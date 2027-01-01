# beckwell-ai-chat

AI のエージェントと話すチャット画面の、通信の解釈 (エンジン) の部分。Beckwell・Astragal・Kayoiji・Queryfolio が
git submodule で使う。素の TypeScript で、Svelte にも Tauri にも依存しない。外部依存は `marked` と `dompurify`
(Markdown の表示だけ) で、使う側のアプリが入れる (`peerDependencies`)。

npm には公開しない。

## 対応する AI

| AI | モジュール | 通信 |
|---|---|---|
| Claude Code | `src/claude.ts` (`createClaudeProtocol`) | CLI の stream-json (`claude -p --input-format stream-json --output-format stream-json`) |
| Codex | `src/codex.ts` (`createCodexProtocol`) | CLI の `codex app-server` (stdio の JSON-RPC) |
| OpenCode など ACP のエージェント | `src/acp.ts` (`createAcpProtocol`) | CLI の `opencode acp` (stdio の JSON-RPC 2.0。Agent Client Protocol v1) |
| fm (Apple Foundation Models) | `src/fm.ts` (`createFmProtocol`) | CLI の `fm respond` (1 通ごとに起動し、標準出力の文章を並べる) |
| ChatGPT (API) | `src/openai-api.ts` (`createOpenAiProtocol`) | OpenAI の Responses API (`POST /v1/responses`、SSE) |
| Claude (API) | `src/anthropic-api.ts` (`createAnthropicProtocol`) | Anthropic の Messages API (`POST /v1/messages`、SSE) |

全部をまとめて読み込む入口 (`index.ts`) は置いていない。アプリは使う AI のモジュールだけを import する
(使わない AI のコードはバンドルに入らない)。プロトコルを選ぶ関数は、アプリの側に数行で書く:

```ts
import { createClaudeProtocol } from 'beckwell-ai-chat/src/claude.ts';
import { createCodexProtocol } from 'beckwell-ai-chat/src/codex.ts';
import type { ChatHost, ChatProtocol, ProtocolOptions } from 'beckwell-ai-chat/src/types.ts';

export type ChatAgent = 'claude' | 'codex';

export function createProtocol(agent: ChatAgent, host: ChatHost, options: ProtocolOptions): ChatProtocol {
  return agent === 'codex' ? createCodexProtocol(host, options) : createClaudeProtocol(host, options);
}
```

## そのほかのモジュール

- `types.ts`: 画面に並べる項目 (`Item`)、画面への口 (`ChatHost`)、プロトコル (`ChatProtocol`)
- `host-tools.ts`: アプリが用意するツール (`hostTools`) を、Claude Code の MCP と Codex の dynamicTools の形に合わせる
- 権限確認の「今後は聞かない」: Claude Code が提案したルール (`permission_suggestions`) のうち、リポジトリの `.claude/settings.local.json` に
  許可を足すものだけが `permission` の項目の `suggestions` に載る。画面はルールを全部見せて選ばせ、選ばれたものを
  `respondPermission(item, 'allow', suggestion)` に渡す。渡さなければ今までどおり 1 回だけの許可になる。管理者がルールを制限している時
  (`managed_rules_only`) と、モードの変更などほかの種類の提案は載らない。Codex と ACP は対応しない
- `questions.ts`: Claude Code の AskUserQuestion の解釈と答えの組み立て。単一選択で自由記述を書いた後に選択肢を押すと、文字は `QuestionDraft.aside` に退避する (答えには入らない)。画面に出すなら `isTextSetAside` で薄く出し、入力欄を押した時に `restoreSetAsideText` で戻す
- `claude-commands.ts`: Claude Code の対話画面だけのコマンド (`/remote-control` (`/rc`)・`/sandbox`・`/status`・
  `/permissions`・`/plan`) の入力の解釈と、結果の Markdown。コマンドと結果は `command` の項目 (ターンの区切りにならない) で並ぶ。stream-json に送ると `isn't available in this environment`
  としか返らないので、`createClaudeProtocol` が control_request で代わりに行う。使うアプリは、`ChatProtocol.hostCommands`
  を補完に足し、送る前に `runCommand` を呼ぶ (`{ ok }` が返れば行った。null なら普通のメッセージ。busy にはしない。`ok` が false なら、コマンドを待つ間に溜めた指示を自動では送らない)。Remote Control の状態は
  `ChatHost.setRemoteControl`、権限のモードは `setPermissionMode` で届く。`/sandbox on` / `off` は Claude Code の中から
  変えられないので、`ChatHost.setSandbox` を持つアプリだけが行う (無ければ案内だけ)。どれも任意で、使わないアプリは今までどおり
- バックグラウンドのタスク: Claude Code の `background_tasks_changed` (`run_in_background` の Bash やサブエージェント) を、
  変わるたびに一覧ごと `ChatHost.setBackgroundTasks` に渡す (任意。`BackgroundTask` の `startedAt` はミリ秒。タスクはターンが終わった後も動き続ける)
- `claude-sessions.ts`: Claude Code がディスクに残したセッションの記録の解釈 (過去のセッションの続き)
- `markdown.ts`: 答えの Markdown を、画面に差し込める HTML にする (marked + DOMPurify)
- `copy.ts`: コードブロックのコピーボタン
- `scroll.ts`: 会話の末尾への自動スクロールを続けるか
- `format.ts`: 「どれだけ前か」の表示
- `api.ts`: API の 2 つに共通する会話の進め方、SSE の解釈、`ApiTransport`

## 画面との約束 (`ChatHost`)

- `ChatHost.items` は、プロトコルが中の項目を直接書き換える (ストリーミングの差分を足す、`streaming` を下ろす、
  権限確認に `decision` を付ける)。Svelte のアプリは `$state` の配列を渡せば、書き換えがそのまま画面に出る。
  Svelte を使わないアプリ (Astragal) は、`push` や `ChatHost` の各メソッドが呼ばれた時と、`handleMessage` の後に
  描き直す
- 書き換える項目は、`push` に渡したものではなく、`host.items` から探し直したものを使う (`$state` は push された
  項目を包み直すので、元の参照を書き換えても画面に出ない)。プロトコルを足す時もこれを守る
- 子プロセスの起動・中継は各アプリの Rust 側にあり、エンジンは関わらない (`agent_start` の引数やイベント名は
  アプリごとに違う)。サンドボックス・承認の方針・MCP の扱いの安全面の差も、アプリの側にある

## 使用率 (`ChatHost.setRateLimits` / `setContextUsage`)

どちらも任意。持たないアプリでは、今までどおり `setUsage` の文字列だけを渡す。

- `setRateLimits`: 利用枠 (5h / 7d など) の丸めていない使用率と、あればリセット時刻 (UNIX 時刻、秒)。Claude Code と Codex
- `setContextUsage`: 会話のコンテキストの使用量と上限。エージェントが両方を報告した時だけ渡し、古くなったら null を渡す
  - Claude Code: `get_context_usage` (`detail: "summary"`。トークンを数える API を呼ばない) を、最初の応答・ターンの終わり・compact・モデルの変更・
    セッションの再開の時に尋ねる。ターンの途中は、メインの会話の応答の使用量で進める。2.1.358 で確かめた
  - Codex: `thread/tokenUsage/updated` の `last.totalTokens` と `modelContextWindow`。0.174 で確かめた
  - ACP (OpenCode): `usage_update` の `used` と `size`。`session/load` とモデルの変更の直後には届かない。OpenCode 2.4.4 で確かめた。
    `setContextUsage` を持つアプリには、`setUsage` の文字列にコンテキストを含めない (費用だけになる)

## セッションを始められなかった時 (`ChatHost.startFailed`)

Codex がプロセスとしては動いているのに、スレッドを始められないことがある (`initialize` / `thread/start` の失敗、
`requireNoMcpTools` で断った時)。理由を `note` で出した後に、任意の `ChatHost.startFailed()` を呼ぶ。この後 `setReady(true)` は
来ないので、アプリは「起動中」の表示をやめ、溜めた指示を送らず、プロセスを止める。持たないアプリは今までどおり (理由の `note` だけ)。

## Codex のオプション (`ProtocolOptions`)

- `clientInfo`: `initialize` で名乗る名前 (既定は Beckwell)
- `threadParams`: `thread/start` / `thread/resume` に足すパラメーター (サンドボックス、承認の方針、指示、モデル)。
  無ければ、相手の `~/.codex/config.toml` の既定に従う
- `requireNoMcpTools`: ツールを持つ MCP サーバーが残っていれば、スレッドを始めない (MCP のツールはサンドボックスの
  外で動く)。断った時の文面は `mcpToolsRemainMessage` で変えられる
- `replayHistory: false`: 続きから始めても、過去のターンを画面に並べない (画面の項目を自分で残しているアプリ用)
- `fullHistory: true`: 続きから始めた時に、過去のターンを全部並べる (既定は新しい側の 100 ターンで、省いた数を `note` で出す)

Claude Code の記録は `readClaudeSessions` を渡すアプリが読むので、どこまで読むかもアプリが決める。一部を省いた時は、
出力の先頭に `@@omitted <古い行の数> <長すぎる行の数>` の行を付けると、エンジンが省いた数を `note` で出す。

## アプリのツール (`ProtocolOptions.hostTools`)

アプリが用意したツールを、エージェントに呼ばせる (Claude Code と Codex)。ツールはアプリの中 (画面の側) で実行する。
別のプロセスもソケットも要らない。`host-tools.ts` が両方の形に合わせる。

```ts
const hostTools: HostTools = {
  name: 'editor',                 // Claude: MCP サーバーの名前 (ツールは mcp__editor__<tool>)。Codex: ツールの名前空間
  description: 'Tools of the editor …',
  tools: [{ name: 'add_box', description: '…', inputSchema: { type: 'object', properties: { x: { type: 'number' } }, required: ['x'] } }],
  async call(tool, args) {
    return { content: [{ type: 'text', text: 'added' }] };   // image は { type: 'image', data: <base64>, mimeType }
  },
};
```

- **Claude Code**: 起動の引数に `--mcp-config` で `claudeMcpConfig(name)` (`{"mcpServers":{"<name>":{"type":"sdk","name":"<name>"}}}`) を
  渡す。Claude Code は MCP の JSON-RPC を control_request (`mcp_message`) で流してくるので、プロトコルが応える。
  権限確認なしで呼ばせるなら `--allowedTools mcp__<name>` も渡す。Claude Code 2.1.352 で確かめた
- **Codex**: `initialize` で `experimentalApi` を名乗り、`thread/start` に `dynamicTools` を渡す (名前空間 1 つにまとめる。
  組み込みのツールと同じ名前のツールは、名前空間が無いと組み込みの方が呼ばれる)。呼び出しは `item/tool/call` で届き、
  項目は `dynamicToolCall` (画面では `tool_use`、名前は `<name>.<tool>`)。続きのスレッド (`thread/resume`) は、
  始めた時のツールを覚えている。codex 0.177 で確かめた
- `call` が投げた例外と、知らないツールの名前は、エージェントに見えるエラーの結果になる (ターンは止まらない)
- `hostTools` を渡さなければ、今までどおり (`mcp_message` と `item/tool/call` は未対応の要求としてエラーを返す)。`dynamicToolCall` の項目も並べない

## ACP (`createAcpProtocol`)

- 3 つ目の引数 `{ agentName }` は注記の文面に使う名前。OpenCode 1.19.6 で確かめている
- `start({ cwd })` の作業ディレクトリで `session/new` (続きは `session/load`。過去の会話が再生される) を送る。
  分からない時 (`null`) は `"."` を送ってエージェントの起動したディレクトリに任せ、本当のパスは `session/list` から知る
- モデルは起動の引数で渡せないので、`ProtocolOptions.model` があればセッションを始めた後に `session/set_config_option` で切り替える
- ファイルの読み書き (`fs/*`) と端末 (`terminal/*`) の機能は申告しない。OpenCode は申告に関わらず `fs/write_text_file` を送るが、
  書き込みは自分で済ませているので、エラーを返して進める
- エージェントからの要求の `id` は 0 から振られ、こちらの要求の `id` と重なる。`method` の有無で見分ける
- 権限確認 (`session/request_permission`) は、Allow を `allow_once`、Deny を `reject_once` の選択肢で返す

## Markdown

`renderMarkdown` は、本文の HTML を文字として見せ、marked が出すタグと属性だけを DOMPurify に通させる
(WebView はアプリのコマンドを呼べるので、スクリプトを実行させない)。リンク先は `href` ではなく `data-href`
(`LINK_ATTRIBUTE`) に入れる。開くのはアプリで、`isExternalLink` が通したものだけにする。

コードブロックにアプリのボタンを足す時は、`configureMarkdown({ codeBlockExtraHtml })` を起動時に 1 回呼ぶ。
足した HTML もサニタイズを通るので、使えるのは `button` と `class` / `type` / `title` / `aria-label` などだけ。
クリックは会話の要素で受ける (`copy.ts` の `handleCopyClick` と同じ形)。

## API で使う 2 つ (ChatGPT / Claude)

- 1 通ごとに HTTP のストリーミングで答えを受ける。会話の履歴はプロトコルが覚えていて、毎回全部を送る
  (OpenAI には `store: false` を付け、サーバーに会話を保存させない)。プロセスは無いので `handleMessage` は使わない
- ツールの実行・権限確認・質問は無い。並べる項目は `user` / `text` / `thinking` / `result` / `note` だけ
- 失敗したターンと、答えの文章が無い (空白だけの) ターンは、利用者のメッセージごと履歴から外す (Anthropic は空の assistant があると以後の要求を断る)。中止したターンは、途中までの答えがあれば履歴に残す
- 通信は `ApiTransport` (アプリが用意する) を通す。認証のヘッダーは口の側で付け、エンジンはトークンを持たない
  - WebView から直接送る: `createOpenAiFetchTransport(apiKey)` / `createAnthropicFetchTransport(apiKey)`。
    トークンが WebView に載る。Anthropic は `anthropic-dangerous-direct-browser-access` を付けて CORS を通す
  - アプリの Rust 側に中継させる: `post` の中で Rust のコマンドを呼び、応答の本文を届いた順に `onChunk` に渡す。
    トークンをキーチェーンなどから Rust で読めば、WebView に載らない。SSE の解釈はエンジンがする
- トークンの保管場所 (キーチェーンなど) は、アプリごとに決める

## import の拡張子

相対 import には `.ts` を付ける (Astragal と Queryfolio のテストは Node でそのまま TS を読むため)。
使う側の tsconfig に `allowImportingTsExtensions: true` が要る (`noEmit` か `emitDeclarationOnly` も要る)。

## 開発

```bash
pnpm install
pnpm check   # tsc (noUnusedLocals / noUnusedParameters / verbatimModuleSyntax を含む、使う側で一番厳しい設定)
pnpm test    # vitest
```

CI (`.github/workflows/ci.yml`) も同じものを走らせる。

## submodule としての使い方

```bash
git submodule add https://github.com/cyberneura/beckwell-ai-chat.git vendor/beckwell-ai-chat
```

- 使う側の CI の `actions/checkout` に `submodules: true` を付ける
- エンジンを変えた時は、先にこのリポジトリへ push してから、使う側の submodule の版を上げて push する
  (順番を逆にすると、使う側の CI が submodule のコミットを取れずに落ちる)
- `marked` と `dompurify` は使う側の `node_modules` から解決される

## ライセンス

MIT。Beckwell (ytyng) から始まったコードなので、ytyng と Cyberneura の両方の著作権表示を `LICENSE` に残している。
