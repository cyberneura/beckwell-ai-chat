import { describe, expect, it } from 'vitest';
import { formatAge, formatElapsed } from './format.ts';
import { createClaudeProtocol } from './claude.ts';
import { parseHistory, parseSessionList, userText } from './claude-sessions.ts';
import type { ChatHost, Item } from './types.ts';

function createHost(): { host: ChatHost; items: Item[]; ready: boolean[] } {
  const items: Item[] = [];
  const ready: boolean[] = [];
  const host: ChatHost = {
    items,
    push: (item) => void items.push(item),
    note: (text, level = 'info') => void items.push({ kind: 'note', text, level }),
    scrollToBottom: () => {},
    write: async () => true,
    setBusy: () => {},
    setReady: (value) => void ready.push(value),
    setSession: () => {},
    setUsage: () => {},
    setWorkingDirectory: () => {},
    setCommands: () => {},
    setModels: () => {},
    clear: () => void items.splice(0),
    restart: () => {},
    interruptFailed: () => {},
  };
  return { host, items, ready };
}

describe('parseSessionList', () => {
  it('セッションごとに、優先度の高い題と更新時刻を取る', () => {
    // Arrange
    const output = [
      '@@session aaaa-1111 1791000000',
      '{"type":"ai-title","aiTitle":"AI が付けた題"}',
      '{"type":"last-prompt","lastPrompt":"最後の入力"}',
      '@@session bbbb-2222 1790000000',
      '{"type":"last-prompt","lastPrompt":" 最後の入力だけ "}',
      '@@session cccc-3333 1789000000',
      '{"type":"custom-title","customTitle":"利用者が付けた名前"}',
      '{"type":"ai-title","aiTitle":"AI が付けた題"}',
      '@@session dddd-4444 ',
      '',
    ].join('\n');

    // Act
    const sessions = parseSessionList(output);

    // Assert
    expect(sessions).toEqual([
      { id: 'aaaa-1111', title: 'AI が付けた題', updatedAt: 1791000000 },
      { id: 'bbbb-2222', title: '最後の入力だけ', updatedAt: 1790000000 },
      { id: 'cccc-3333', title: '利用者が付けた名前', updatedAt: 1789000000 },
      { id: 'dddd-4444', title: '', updatedAt: null },
    ]);
  });

  it('壊れた行と、セッションの行より前の行は無視する', () => {
    // Arrange
    const output = ['{"type":"ai-title","aiTitle":"持ち主がいない"}', '@@session aaaa-1111 1', '{"type":"ai-title","aiTit'].join('\n');

    // Act
    const sessions = parseSessionList(output);

    // Assert
    expect(sessions).toEqual([{ id: 'aaaa-1111', title: '', updatedAt: 1 }]);
  });
});

describe('userText', () => {
  it.each([
    ['そのまま出す', 'そのまま出す'],
    [[{ type: 'text', text: '1 行目' }, { type: 'image' }, { type: 'text', text: '2 行目' }], '1 行目\n2 行目'],
    ['<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args>short</command-args>', '/compact short'],
    ['<command-name>/clear</command-name>\n<command-args></command-args>', '/clear'],
    ['<bash-input> ls -la</bash-input>', '! ls -la'],
  ])('%j を画面に出す文字にする', (content, expected) => {
    expect(userText(content)).toBe(expected);
  });

  it.each([
    ['<local-command-stdout>done</local-command-stdout>'],
    ['<local-command-caveat>Caveat</local-command-caveat>'],
    ['<bash-stdout>out</bash-stdout><bash-stderr></bash-stderr>'],
    ['<system-reminder>reminder</system-reminder>'],
    [[{ type: 'tool_result', tool_use_id: 't1', content: 'x' }]],
    [''],
    [undefined],
  ])('%j は出さない', (content) => {
    expect(userText(content)).toBeNull();
  });
});

describe('parseHistory', () => {
  it('会話の行だけを、種類を付けて取り出す', () => {
    // Arrange
    const output = [
      '{"type":"mode","mode":"normal"}',
      '{"type":"user","message":{"content":"質問"}}',
      '{"type":"user","isMeta":true,"message":{"content":"差し込まれたメッセージ"}}',
      '{"type":"assistant","isSidechain":true,"message":{"content":[]}}',
      '{"type":"user","isCompactSummary":true,"message":{"content":"要約"}}',
      '{"message":{"content":[{"type":"text","text":"答え"}]},"type":"assistant"}',
      '{"type":"assistant","message":{"con',
    ].join('\n');

    // Act
    const entries = parseHistory(output);

    // Assert
    expect(entries.map((entry) => entry.type)).toEqual(['user', 'compacted', 'assistant']);
  });
});

describe('createClaudeProtocol の再開', () => {
  it('過去の会話を並べてから ready にする', async () => {
    // Arrange
    const record = [
      '{"type":"user","message":{"content":"ファイルを読んで"}}',
      '{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"考える"}]}}',
      '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"a.txt"}}]}}',
      '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"中身"}]}}',
      '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t2","name":"Bash","input":{"command":"sleep 100"}}]}}',
      '{"type":"assistant","message":{"content":[{"type":"text","text":"読んだ"}]}}',
    ].join('\n');
    const requested: (string | null)[] = [];
    const { host, items, ready } = createHost();
    const protocol = createClaudeProtocol(host, {
      resume: 'aaaa-1111',
      readClaudeSessions: async (sessionId) => {
        requested.push(sessionId);
        expect(ready).toEqual([]);
        return record;
      },
    });

    // Act
    await protocol.start();

    // Assert
    expect(requested).toEqual(['aaaa-1111']);
    expect(ready).toEqual([true]);
    expect(items).toEqual([
      { kind: 'user', text: 'ファイルを読んで' },
      { kind: 'thinking', text: '考える', streaming: false },
      { kind: 'tool_use', toolUseId: 't1', name: 'Read', input: { file_path: 'a.txt' }, result: '中身', isError: false },
      { kind: 'tool_use', toolUseId: 't2', name: 'Bash', input: { command: 'sleep 100' }, result: '(no result in the session record)', isError: false },
      { kind: 'text', text: '読んだ', streaming: false },
      { kind: 'note', text: 'resumed session aaaa-1111', level: 'info' },
    ]);
  });

  it('記録の一部が省かれていたら、会話の前にその数を出す', async () => {
    // Arrange
    const line = '{"type":"user","message":{"content":"@@omitted 9 9"}}';
    const start = async (output: string) => {
      const { host, items } = createHost();
      await createClaudeProtocol(host, { resume: 'aaaa-1111', readClaudeSessions: async () => output }).start();
      return items.filter((item) => item.kind === 'note' || item.kind === 'user').map((item) => item.text);
    };

    // Act
    const shortened = await start(`@@omitted 12 3\n${line}\n`);
    const whole = await start(`${line}\n`);

    // Assert: 会話の中に同じ文字があっても、省いた知らせとは読まない
    expect(shortened).toEqual(['(12 earlier entries are not shown)', '(3 entries are too long to show)', '@@omitted 9 9', 'resumed session aaaa-1111']);
    expect(whole).toEqual(['@@omitted 9 9', 'resumed session aaaa-1111']);
  });

  it('記録を読めなくても、理由を出して ready にする', async () => {
    // Arrange
    const { host, items, ready } = createHost();
    const protocol = createClaudeProtocol(host, {
      resume: 'aaaa-1111',
      readClaudeSessions: async () => {
        throw 'Session not found';
      },
    });

    // Act
    await protocol.start();

    // Assert
    expect(ready).toEqual([true]);
    expect(items).toEqual([{ kind: 'note', text: 'Could not read the session record: Session not found', level: 'error' }]);
  });

  it('新しく始める時は記録を読まず、一覧は求められた時に読む', async () => {
    // Arrange
    const requested: (string | null)[] = [];
    const { host, items, ready } = createHost();
    const protocol = createClaudeProtocol(host, {
      resume: null,
      readClaudeSessions: async (sessionId) => {
        requested.push(sessionId);
        return '@@session aaaa-1111 5\n{"type":"last-prompt","lastPrompt":"前の入力"}\n';
      },
    });

    // Act
    await protocol.start();
    const sessions = await protocol.listSessions();

    // Assert
    expect(ready).toEqual([true]);
    expect(items).toEqual([]);
    expect(requested).toEqual([null]);
    expect(sessions).toEqual([{ id: 'aaaa-1111', title: '前の入力', updatedAt: 5 }]);
  });
});

describe('formatAge', () => {
  it.each([
    [0, '1m ago'],
    [59 * 60, '59m ago'],
    [3600, '1h ago'],
    [23 * 3600, '23h ago'],
    [3 * 86400, '3d ago'],
    [-10, '1m ago'],
  ])('%i 秒前を %s と表す', (seconds, expected) => {
    expect(formatAge(1000000 - seconds, 1000000)).toBe(expected);
  });
});

describe('formatElapsed', () => {
  it.each([
    [-5, 'just now'],
    [9, 'just now'],
    [10, '10 seconds ago'],
    [29, '10 seconds ago'],
    [30, '30 seconds ago'],
    [60, '1 minute ago'],
    [119, '1 minute ago'],
    [89 * 60, '89 minutes ago'],
    [90 * 60, '2 hours ago'],
    [35 * 3600, '35 hours ago'],
    [36 * 3600, '2 days ago'],
  ])('%i 秒前を %s と表す', (seconds, expected) => {
    expect(formatElapsed(1_000_000_000 - seconds * 1000, 1_000_000_000)).toBe(expected);
  });
});
