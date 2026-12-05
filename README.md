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
| pi | `src/pi.ts` (`createPiProtocol`) | CLI の `pi --mode rpc` (stdio の JSONL) |
| Aider | `src/aider.ts` (`createAiderProtocol`) | aider の Python で動かす中継 `src/aider-bridge.py` (stdio の JSONL) |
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
- `questions.ts`: Claude Code の AskUserQuestion の解釈と答えの組み立て
- `claude-commands.ts`: Claude Code の対話画面だけのコマンド (`/remote-control` (`/rc`)・`/sandbox`・`/status`・
  `/permissions`・`/plan`) の入力の解釈と、結果の Markdown。コマンドと結果は `command` の項目 (ターンの区切りにならない) で並ぶ。stream-json に送ると `isn't available in this environment`
  としか返らないので、`createClaudeProtocol` が control_request で代わりに行う。使うアプリは、`ChatProtocol.hostCommands`
  を補完に足し、送る前に `runCommand` を呼ぶ (`{ ok }` が返れば行った。null なら普通のメッセージ。busy にはしない。`ok` が false なら、コマンドを待つ間に溜めた指示を自動では送らない)。Remote Control の状態は
  `ChatHost.setRemoteControl`、権限のモードは `setPermissionMode` で届く。`/sandbox on` / `off` は Claude Code の中から
  変えられないので、`ChatHost.setSandbox` を持つアプリだけが行う (無ければ案内だけ)。どれも任意で、使わないアプリは今までどおり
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

## Codex のオプション (`ProtocolOptions`)

- `clientInfo`: `initialize` で名乗る名前 (既定は Beckwell)
- `threadParams`: `thread/start` / `thread/resume` に足すパラメーター (サンドボックス、承認の方針、指示、モデル)。
  無ければ、相手の `~/.codex/config.toml` の既定に従う
- `requireNoMcpTools`: ツールを持つ MCP サーバーが残っていれば、スレッドを始めない (MCP のツールはサンドボックスの
  外で動く)。断った時の文面は `mcpToolsRemainMessage` で変えられる
- `replayHistory: false`: 続きから始めても、過去のターンを画面に並べない (画面の項目を自分で残しているアプリ用)

## ACP (`createAcpProtocol`)

- 3 つ目の引数 `{ agentName }` は注記の文面に使う名前。OpenCode 1.19.6 で確かめている
- `start({ cwd })` の作業ディレクトリで `session/new` (続きは `session/load`。過去の会話が再生される) を送る。
  分からない時 (`null`) は `"."` を送ってエージェントの起動したディレクトリに任せ、本当のパスは `session/list` から知る
- モデルは起動の引数で渡せないので、`ProtocolOptions.model` があればセッションを始めた後に `session/set_config_option` で切り替える
- ファイルの読み書き (`fs/*`) と端末 (`terminal/*`) の機能は申告しない。OpenCode は申告に関わらず `fs/write_text_file` を送るが、
  書き込みは自分で済ませているので、エラーを返して進める
- エージェントからの要求の `id` は 0 から振られ、こちらの要求の `id` と重なる。`method` の有無で見分ける
- 権限確認 (`session/request_permission`) は、Allow を `allow_once`、Deny を `reject_once` の選択肢で返す

## pi (`createPiProtocol`)

- pi はツールの実行に権限の確認をしない。拡張が `extension_ui_request` で尋ねた時だけ、`confirm` を権限確認の項目に、
  `select` / `input` / `editor` を質問の項目にする。時間切れになった問いは押せなくする
- 続きは、アプリが起動の引数 `--session <ID>` で開く。プロトコルは `get_messages` で過去の会話を並べる
- pi の RPC には過去のセッションの一覧が無いので、`listSessions` は空を返す
- ターンの終わりは `agent_settled` (`agent_end` は自動の再試行の前にも届く)。拡張のコマンドなどで
  エージェントが動かなかった `prompt` (`disposition: "handled"`) は、応答で busy を解く

## Aider (`createAiderProtocol`)

aider には機械向けの通信のモードが無いので、aider の Python の中で動く中継 `src/aider-bridge.py` と話す。
aider-chat 0.86 で確かめている。

- 起動はアプリの役目: aider が入った Python で `python -c <aider-bridge.py の中身> --no-fancy-input --no-pretty [aider の引数]`
  を実行する。Python は aider の実行ファイルの shebang から探せる (uv / pipx / Homebrew は `#!<python>`。パスが長い時は
  `#!/bin/sh` の次の行に `'''exec' '<python>' "$0" "$@"`)。モデルは `--model`、確認を全部 yes にするのは `--yes-always`
  (シェルのコマンドの実行には aider が no と答える)
- 中継は `aider.main.main` をそのまま動かし、画面の入出力 (`InputOutput`) と対話のループ (`Coder.run`) を差し替える。
  `.aider.conf.yml` や `.env` は aider の起動と同じく読まれる
- 標準入力: `{"type":"prompt","text"}` (`/` と `!` で始まれば aider のコマンド)、`{"type":"interrupt"}`、
  `{"type":"response","id","answer"}` (確認への返事。`yes` / `no` / `all` / `skip` / `dont`)、`{"type":"response","id","text"}` (入力への返事。text が無ければ既定の値)
- 標準出力: `ready` (版・コマンドの一覧・状態) → 各ターンは `text_delta` / `thinking_delta` (`message` は答えの通し番号。出力の上限に達した答えの続きは同じ番号)、
  `message_end`、`assistant` (ストリーミングしない時の答え)、`output` (aider の表示。`level` は info / warning / error)、
  `request` (確認 `kind: confirm` と入力 `kind: prompt`)、`request_cancelled`、`commit` (自動コミットとその差分)、`turn_end`
  (`interrupted`、そのターンの `cost` / `tokensSent` / `tokensReceived` と状態)。`/model` や `/chat-mode` で Coder が替わると `state`。
  状態はモデル・編集の形式・作業ディレクトリ (git のルート)・チャットに入れたファイル。aider を読めない時は `fatal`
- 起動の途中 (`ready` の前) にも確認が届く (git リポジトリの作成、`.gitignore` への追記など)
- 中止は、中継が aider の中で `KeyboardInterrupt` を起こす (端末の ^C と同じ)。返事待ちの確認は `request_cancelled` で閉じる。
  送ったがまだ始まっていない prompt も止め、`turn_end` (interrupted) だけを返す。ターンの外 (起動の途中の確認を含む) の中止は無視する。
  実行中の `/run` のコマンドは止まらないことがある
- 中継は `python -c` が sys.path の先頭に入れる作業ディレクトリを取り除く (利用者のリポジトリの `json.py` などが標準ライブラリより先に読まれないように)
- yes / no だけの確認は権限確認の項目に、選択肢の多い確認 (Yes to all、Don't ask again) と入力は質問の項目にする
- 続けて届いた `output` は 1 つの注記にまとめる (改行でつなぐ)。セッションの ID と過去のセッションの一覧は無い
  (`listSessions` は空)。モデルの一覧も出さない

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
pnpm test:aider-bridge   # aider-bridge.py を偽の aider (tests/fake_aider) で動かす (python3 の標準ライブラリだけ)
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
