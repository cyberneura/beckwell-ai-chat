import { describe, expect, it } from 'vitest';
import { createClaudeProtocol } from './claude.ts';
import { collectAnswers, emptyDraft, formatAnswer, parseQuestions, setText, toggleOption } from './questions.ts';
import type { ChatHost, Item, ProtocolOptions, QuestionItem } from './types.ts';

const input = {
  title: 'Before I build it',
  questions: [
    {
      question: 'How should I format the output?',
      header: 'Format',
      options: [
        { label: 'Summary', description: 'Brief overview' },
        { label: 'Detailed', description: 'Full explanation' },
      ],
      multiSelect: false,
    },
    {
      question: 'Which sections should I include?',
      header: 'Sections',
      options: [{ label: 'Introduction' }, { label: 'Conclusion' }],
      multiSelect: true,
    },
  ],
};

function createHost() {
  const items: Item[] = [];
  const written: any[] = [];
  const host: ChatHost = {
    items,
    push: (item) => void items.push(item),
    note: (text, level = 'info') => void items.push({ kind: 'note', text, level }),
    scrollToBottom: () => {},
    write: async (payload) => {
      written.push(payload);
      return true;
    },
    setBusy: () => {},
    setReady: () => {},
    setSession: () => {},
    setUsage: () => {},
    setWorkingDirectory: () => {},
    setCommands: () => {},
    setModels: () => {},
    clear: () => void items.splice(0),
    restart: () => {},
    interruptFailed: () => {},
  };
  return { host, items, written };
}

const options: ProtocolOptions = { resume: null, readClaudeSessions: async () => '' };

describe('parseQuestions', () => {
  it('reads choice questions with their options and defaults the kind to choice', () => {
    // Act
    const questions = parseQuestions(input);

    // Assert
    expect(questions).toHaveLength(2);
    expect(questions?.[0]).toMatchObject({ question: 'How should I format the output?', header: 'Format', kind: 'choice', multiSelect: false });
    expect(questions?.[0].options).toEqual([
      { label: 'Summary', description: 'Brief overview' },
      { label: 'Detailed', description: 'Full explanation' },
    ]);
    expect(questions?.[1]).toMatchObject({ multiSelect: true, options: [{ label: 'Introduction', description: '' }, { label: 'Conclusion', description: '' }] });
  });

  it('reads text and number questions, which have no options', () => {
    // Arrange
    const raw = {
      questions: [
        { question: 'Name?', header: 'Name', kind: 'text', description: 'Lowercase', placeholder: 'e.g. foo' },
        { question: 'Width?', header: 'Width', kind: 'number', min: 1, max: 10, step: 1, defaultValue: 4, unit: 'px' },
      ],
    };

    // Act
    const questions = parseQuestions(raw)!;

    // Assert
    expect(questions[0]).toMatchObject({ kind: 'text', description: 'Lowercase', placeholder: 'e.g. foo', options: [] });
    expect(questions[1]).toMatchObject({ kind: 'number', min: 1, max: 10, step: 1, unit: 'px' });
    expect(emptyDraft(questions[1], raw)).toEqual({ selected: [], text: '4' });
  });

  it('returns null for input that is not a question (so it is shown as a plain permission)', () => {
    expect(parseQuestions({})).toBeNull();
    expect(parseQuestions({ questions: [] })).toBeNull();
    expect(parseQuestions({ questions: [{ header: 'x' }] })).toBeNull();
    expect(parseQuestions({ questions: [{ question: 'Pick', options: [] }] })).toBeNull();
    // 答えは質問文をキーにするので、重複した質問文や選択肢は受け付けない (Claude Code 自身も拒否する)
    const two = { question: 'Same?', header: 'A', options: [{ label: 'X' }, { label: 'Y' }] };
    expect(parseQuestions({ questions: [two, { ...two, header: 'B' }] })).toBeNull();
    expect(parseQuestions({ questions: [{ question: 'Dup?', options: [{ label: 'X' }, { label: 'X' }] }] })).toBeNull();
  });
});

describe('answers', () => {
  it('joins multi-select labels in option order and appends free text', () => {
    // Arrange
    const question = parseQuestions(input)![1];
    const draft = emptyDraft(question, input);

    // Act
    toggleOption(question, draft, 'Conclusion');
    toggleOption(question, draft, 'Introduction');
    draft.text = ' Appendix ';

    // Assert
    expect(formatAnswer(question, draft)).toBe('Introduction, Conclusion, Appendix');
  });

  it('replaces the selection for single-select questions and clears it when pressed again', () => {
    // Arrange
    const question = parseQuestions(input)![0];
    const draft = emptyDraft(question, input);

    // Act / Assert
    toggleOption(question, draft, 'Summary');
    toggleOption(question, draft, 'Detailed');
    expect(draft.selected).toEqual(['Detailed']);
    toggleOption(question, draft, 'Detailed');
    expect(formatAnswer(question, draft)).toBeNull();
  });

  it('lets free text replace the option of a single-select question, never both', () => {
    // Arrange
    const question = parseQuestions(input)![0];
    const draft = emptyDraft(question, input);

    // Act / Assert
    toggleOption(question, draft, 'Summary');
    setText(question, draft, 'Table');
    expect(draft.selected).toEqual([]);
    expect(formatAnswer(question, draft)).toBe('Table');
    toggleOption(question, draft, 'Detailed');
    expect(draft.text).toBe('');
    expect(formatAnswer(question, draft)).toBe('Detailed');
  });

  it('keeps a question named __proto__ as an own property of the answers', () => {
    // Arrange
    const raw = { questions: [{ question: '__proto__', header: 'Odd', options: [{ label: 'A' }, { label: 'B' }] }] };
    const questions = parseQuestions(raw)!;
    const drafts = questions.map((question) => emptyDraft(question, raw));
    toggleOption(questions[0], drafts[0], 'B');

    // Act
    const answers = collectAnswers(questions, drafts)!;

    // Assert
    expect(Object.hasOwn(answers, '__proto__')).toBe(true);
    expect(JSON.parse(JSON.stringify(answers))).toEqual({ ['__proto__']: 'B' });
  });

  it('accepts a number answer only within min..max', () => {
    // Arrange
    const raw = { questions: [{ question: 'Width?', header: 'Width', kind: 'number', min: 1, max: 10 }] };
    const question = parseQuestions(raw)![0];
    const draft = emptyDraft(question, raw);

    // Act / Assert
    expect(formatAnswer(question, draft)).toBeNull();
    setText(question, draft, '11');
    expect(formatAnswer(question, draft)).toBeNull();
    setText(question, draft, 'abc');
    expect(formatAnswer(question, draft)).toBeNull();
    setText(question, draft, '7');
    expect(formatAnswer(question, draft)).toBe('7');
  });

  it('collects nothing while any question is unanswered', () => {
    // Arrange
    const questions = parseQuestions(input)!;
    const drafts = questions.map((question) => emptyDraft(question, input));
    toggleOption(questions[0], drafts[0], 'Summary');

    // Act / Assert
    expect(collectAnswers(questions, drafts)).toBeNull();
    drafts[1].text = 'none';
    expect(collectAnswers(questions, drafts)).toEqual({ 'How should I format the output?': 'Summary', 'Which sections should I include?': 'none' });
  });
});

describe('Claude の AskUserQuestion', () => {
  it('shows the questions as a question item and returns the answers in updatedInput', async () => {
    // Arrange
    const { host, items, written } = createHost();
    const protocol = createClaudeProtocol(host, options);

    // Act
    protocol.handleMessage({ type: 'control_request', request_id: 'req-1', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input } });
    const item = items[0] as QuestionItem;
    await protocol.answerQuestion!(item, { 'How should I format the output?': 'Summary', 'Which sections should I include?': 'Introduction, Conclusion' });

    // Assert
    expect(item.kind).toBe('question');
    expect(item.title).toBe('Before I build it');
    expect(written).toEqual([
      {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'req-1',
          response: {
            behavior: 'allow',
            updatedInput: { ...input, answers: { 'How should I format the output?': 'Summary', 'Which sections should I include?': 'Introduction, Conclusion' } },
          },
        },
      },
    ]);
  });

  it('denies the tool call when the user declines to answer', async () => {
    // Arrange
    const { host, items, written } = createHost();
    const protocol = createClaudeProtocol(host, options);
    protocol.handleMessage({ type: 'control_request', request_id: 'req-2', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input } });

    // Act
    await protocol.answerQuestion!(items[0] as QuestionItem, null);

    // Assert
    expect(written[0].response.response).toEqual({ behavior: 'deny', message: 'The user declined to answer.' });
  });

  it('falls back to a permission item when the questions cannot be read', () => {
    // Arrange
    const { host, items } = createHost();
    const protocol = createClaudeProtocol(host, options);

    // Act
    protocol.handleMessage({ type: 'control_request', request_id: 'req-3', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: 'oops' } } });

    // Assert
    expect(items[0]).toMatchObject({ kind: 'permission', toolName: 'AskUserQuestion', requestId: 'req-3' });
  });
});
