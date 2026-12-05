# AI エージェント向けの情報

チャットのエンジン (Claude Code / Codex / OpenCode (ACP) / pi / Aider / fm の CLI、OpenAI / Anthropic の API との通信の解釈)。仕様は README.md にある。

- 使う側 (Beckwell・Astragal・Kayoiji・Queryfolio) は git submodule で取り込む。変えたら、使う側の 4 つで型検査とテストが通るかを考える
- tsconfig は使う側で一番厳しい設定にしてある (`noUnusedLocals` / `noUnusedParameters` / `verbatimModuleSyntax`)。緩めない
- 相対 import には `.ts` を付ける
- Svelte や Tauri や DOM の要素 (markdown.ts と copy.ts の DOMPurify / クリックの処理を除く) に依存させない
- `ChatHost.items` の項目は、`host.items` から探し直して書き換える (README の「画面との約束」)
- アプリ固有の名前や文面は、オプションで渡させる (例: Codex の `clientInfo`、`mcpToolsRemainMessage`)

```bash
pnpm check
pnpm test
pnpm test:aider-bridge   # aider-bridge.py のテスト (python3)
```
