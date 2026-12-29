import { describe, expect, it } from 'vitest';
import { createClaudeProtocol } from './claude.ts';
import type { ChatHost, Item, PermissionItem } from './types.ts';

function setup(write: (payload: any) => boolean = () => true) {
  const items: Item[] = [];
  const written: any[] = [];
  const host: ChatHost = {
    items,
    push: (item) => void items.push(item),
    note: (text, level = 'info') => void items.push({ kind: 'note', text, level }),
    scrollToBottom: () => {},
    write: async (payload) => {
      written.push(payload);
      return write(payload);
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
  const protocol = createClaudeProtocol(host, { resume: null, readClaudeSessions: async () => '' });
  const ask = (extra: Record<string, unknown>): PermissionItem => {
    protocol.handleMessage({ type: 'control_request', request_id: 'p1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'npm test' }, ...extra } });
    const item = items.at(-1);
    if (item?.kind !== 'permission') throw new Error('no permission item');
    return item;
  };
  return { protocol, written, ask };
}

// Claude Code 2.1.357 が実際に送ってきた形
const npm = { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test *' }], behavior: 'allow', destination: 'localSettings' };
const mode = { type: 'setMode', mode: 'acceptEdits', destination: 'session' };

describe('権限確認のルールの提案 (Claude)', () => {
  it('offers the suggested rules and sends the chosen one back', async () => {
    // Arrange
    const { protocol, written, ask } = setup();

    // Act
    const item = ask({ permission_suggestions: [mode, npm] });
    await protocol.respondPermission(item, 'allow', item.suggestions![0]);

    // Assert
    expect(item.suggestions).toEqual([{ rules: [{ toolName: 'Bash', content: 'npm test *' }] }]);
    expect(written.at(-1).response).toEqual({
      subtype: 'success',
      request_id: 'p1',
      response: { behavior: 'allow', updatedInput: { command: 'npm test' }, updatedPermissions: [npm] },
    });
  });

  it('saves nothing for a plain allow or a deny', async () => {
    const { protocol, written, ask } = setup();
    const item = ask({ permission_suggestions: [npm] });
    await protocol.respondPermission(item, 'allow');
    await protocol.respondPermission(item, 'deny', item.suggestions![0]);
    expect(written.map((payload) => payload.response.response)).toEqual([
      { behavior: 'allow', updatedInput: { command: 'npm test' } },
      { behavior: 'deny', message: 'The user denied this tool call.' },
    ]);
  });

  it('sends every rule of the chosen suggestion, and none of the others', async () => {
    const { protocol, written, ask } = setup();
    const two = { ...npm, rules: [{ toolName: 'Bash', ruleContent: 'git log *' }, { toolName: 'WebFetch', ruleContent: 'domain:example.com' }] };
    const item = ask({ permission_suggestions: [npm, two] });
    await protocol.respondPermission(item, 'allow', item.suggestions![1]);
    expect(written.at(-1).response.response.updatedPermissions).toEqual([two]);
  });

  it('allows only once when the suggestion was not offered for this request', async () => {
    const { protocol, written, ask } = setup();
    const { suggestions } = ask({ permission_suggestions: [npm] });
    const managed = ask({ permission_suggestions: [npm], managed_rules_only: true });
    await protocol.respondPermission(managed, 'allow', suggestions![0]);
    expect(written.at(-1).response.response).toEqual({ behavior: 'allow', updatedInput: { command: 'npm test' } });
  });

  it('sends only what was shown, and keeps a rule for a whole tool without content', async () => {
    const { protocol, written, ask } = setup();
    const item = ask({ permission_suggestions: [{ ...npm, rules: [{ toolName: 'WebSearch', note: 'x' }], extra: true }] });
    await protocol.respondPermission(item, 'allow', item.suggestions![0]);
    expect(item.suggestions).toEqual([{ rules: [{ toolName: 'WebSearch' }] }]);
    expect(written.at(-1).response.response.updatedPermissions).toEqual([{ ...npm, rules: [{ toolName: 'WebSearch' }] }]);
  });

  it.each([
    ['no suggestions', {}],
    ['a broken list', { permission_suggestions: 'oops' }],
    ['rules managed by the administrator', { permission_suggestions: [npm], managed_rules_only: true }],
    ['a mode change', { permission_suggestions: [mode] }],
    ['another destination', { permission_suggestions: [{ ...npm, destination: 'userSettings' }, { ...npm, destination: 'session' }] }],
    ['a rule that is not an allow', { permission_suggestions: [{ ...npm, behavior: 'deny' }] }],
    ['rules that cannot be read', { permission_suggestions: [null, { ...npm, rules: [] }, { ...npm, rules: [npm.rules[0], { toolName: 'Bash', ruleContent: 1 }] }] }],
  ])('offers nothing for %s', (_name, extra) => {
    const { ask } = setup();
    expect(ask(extra)).not.toHaveProperty('suggestions');
  });

  it('lets the user choose again when the answer could not be sent', async () => {
    const { protocol, ask } = setup(() => false);
    const item = ask({ permission_suggestions: [npm] });
    item.decision = 'allow';
    await protocol.respondPermission(item, 'allow', item.suggestions![0]);
    expect(item.decision).toBeNull();
    expect(item.suggestions).toHaveLength(1);
  });
});
