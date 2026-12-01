import { afterEach, describe, expect, it, vi } from 'vitest';
import { codeSpan, formatPermissionRules, formatSandbox, formatStatus, parseHostCommand } from './claude-commands.ts';
import { COMMAND_TIMEOUT_MS, createClaudeProtocol } from './claude.ts';
import type { ChatHost, Item, RemoteControlState } from './types.ts';

function createHost(extra: Partial<ChatHost> = {}) {
  const items: Item[] = [];
  const written: any[] = [];
  const state = { busy: false, remoteControl: [] as (RemoteControlState | null)[], modes: [] as (string | null)[], writable: true };
  const host: ChatHost = {
    items,
    push: (item) => void items.push(item),
    note: (text, level = 'info') => void items.push({ kind: 'note', text, level }),
    scrollToBottom: () => {},
    write: async (payload) => {
      if (!state.writable) return false;
      written.push(payload);
      return true;
    },
    setBusy: (value) => void (state.busy = value),
    setReady: () => {},
    setSession: () => {},
    setUsage: () => {},
    setWorkingDirectory: () => {},
    setCommands: () => {},
    setModels: () => {},
    clear: () => {},
    restart: () => {},
    interruptFailed: () => {},
    setRemoteControl: (value) => void state.remoteControl.push(value),
    setPermissionMode: (mode) => void state.modes.push(mode),
    ...extra,
  };
  return { host, items, written, state };
}

const options = { resume: null, readClaudeSessions: async () => '' };
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const outputs = (items: Item[]) => items.filter((i) => i.kind === 'command').map((i) => (i.kind === 'command' ? i.output : ''));
const notes = (items: Item[]) => items.filter((i) => i.kind === 'note').map((i) => (i.kind === 'note' ? i.text : ''));

// 最後に書いた control_request に応える
function respond(protocol: ReturnType<typeof createClaudeProtocol>, written: any[], response: Record<string, unknown> | null, error?: string) {
  const request = written.at(-1);
  protocol.handleMessage({
    type: 'control_response',
    response: error
      ? { subtype: 'error', request_id: request.request_id, error }
      : { subtype: 'success', request_id: request.request_id, ...(response ? { response } : {}) },
  });
}

describe('parseHostCommand', () => {
  it('reads the command and its argument, mapping /rc to /remote-control', () => {
    // Arrange
    const inputs = ['/rc', '/remote-control my laptop', ' /sandbox off ', '/plan', '/status', '/permissions'];

    // Act
    const parsed = inputs.map(parseHostCommand);

    // Assert
    expect(parsed).toEqual([
      { name: 'remote-control', args: '' },
      { name: 'remote-control', args: 'my laptop' },
      { name: 'sandbox', args: 'off' },
      { name: 'plan', args: '' },
      { name: 'status', args: '' },
      { name: 'permissions', args: '' },
    ]);
  });

  it('leaves other commands, multi-line messages and prototype names to the agent', () => {
    // Arrange
    const inputs = ['/model sonnet', '/statusline', 'status', '/status\nand more', '/constructor', '/__proto__'];

    // Act
    const parsed = inputs.map(parseHostCommand);

    // Assert
    expect(parsed).toEqual([null, null, null, null, null, null]);
  });
});

describe('formatting', () => {
  it('wraps code spans in a fence longer than the backticks inside', () => {
    expect(codeSpan('Bash(echo `x`)')).toBe('``Bash(echo `x`)``');
    expect(codeSpan('`a')).toBe('`` `a ``');
  });

  it('shows status values as code spans so a value cannot become a link', () => {
    // Arrange
    const status = { sections: [{ title: 'Session', rows: [{ label: 'cwd', value: '[x](javascript:alert(1))' }] }] };

    // Act
    const text = formatStatus(status);

    // Assert
    expect(text).toContain('**Session**');
    expect(text).toContain('- cwd: `[x](javascript:alert(1))`');
  });

  it('lists the sandbox restrictions only while it is enabled and offers the opposite switch', () => {
    // Arrange
    const restrictions = { fs_deny_read: ['~/.ssh'], network_allowed_domains: ['github.com'] };

    // Act
    const enabled = formatSandbox({ supported: true, enabled: true, enabled_in_settings: true, mode: 'regular', restrictions }, true);
    const disabled = formatSandbox({ supported: true, enabled: false, enabled_in_settings: false, restrictions }, false);

    // Assert
    expect(enabled).toContain('**Sandbox**: enabled (regular)');
    expect(enabled).toContain('- Deny read: `~/.ssh`');
    expect(enabled).toContain('`/sandbox off`');
    expect(disabled).toContain('**Sandbox**: disabled');
    expect(disabled).not.toContain('Deny read');
    expect(disabled).not.toContain('/sandbox on');
  });

  it('groups the permission rules by behavior', () => {
    // Arrange
    const response = {
      state: {
        rules: [
          { behavior: 'deny', source: 'userSettings', rule: 'Read(~/.ssh/**)' },
          { behavior: 'allow', source: 'projectSettings', rule: 'Bash(gh *)' },
        ],
      },
    };

    // Act
    const text = formatPermissionRules(response, 'auto');

    // Assert
    expect(text.indexOf('Allow:')).toBeLessThan(text.indexOf('Deny:'));
    expect(text).toContain('- `Bash(gh *)` (projectSettings)');
    expect(text).toContain('(mode: auto)');
  });
});

describe('Claude host commands', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not handle a normal message', async () => {
    // Arrange
    const { host, written } = createHost();
    const protocol = createClaudeProtocol(host, options);

    // Act
    const handled = await protocol.runCommand!('/model sonnet');

    // Assert
    expect(handled).toBeNull();
    expect(written).toEqual([]);
  });

  it('starts Remote Control and shows the session URL, then disconnects with /rc off', async () => {
    // Arrange
    const { host, items, written, state } = createHost();
    const protocol = createClaudeProtocol(host, options);

    // Act
    const on = protocol.runCommand!('/rc laptop');
    await flush();
    const onRequest = written.at(-1);
    protocol.handleMessage({ type: 'system', subtype: 'bridge_state', state: 'ready' });
    respond(protocol, written, { session_url: 'https://claude.ai/code/session_1', bridge_session_id: 'cse_1' });
    protocol.handleMessage({ type: 'system', subtype: 'bridge_state', state: 'connected' });
    await on;
    const off = protocol.runCommand!('/rc off');
    await flush();
    const offRequest = written.at(-1);
    respond(protocol, written, null);
    await off;

    // Assert
    expect(onRequest.request).toEqual({ subtype: 'remote_control', enabled: true, name: 'laptop' });
    expect(offRequest.request).toEqual({ subtype: 'remote_control', enabled: false });
    expect(items.map((i) => i.kind)).toEqual(['command', 'command']);
    expect(outputs(items)[0]).toContain('[https://claude\\.ai/code/session\\_1](https://claude.ai/code/session_1)');
    expect(outputs(items)[1]).toBe('Remote Control disconnected.');
    expect(state.remoteControl).toEqual([
      { state: 'connecting', url: null },
      { state: 'ready', url: null },
      { state: 'ready', url: 'https://claude.ai/code/session_1' },
      { state: 'connected', url: 'https://claude.ai/code/session_1' },
      null,
    ]);
    expect(notes(items)).toEqual([]);
    expect(state.busy).toBe(false);
  });

  it('shows the URL again without reconnecting when /rc is sent while connected', async () => {
    // Arrange
    const { host, items, written } = createHost();
    const protocol = createClaudeProtocol(host, options);
    const on = protocol.runCommand!('/remote-control');
    await flush();
    respond(protocol, written, { session_url: 'https://claude.ai/code/session_1' });
    await on;

    // Act
    await protocol.runCommand!('/rc');

    // Assert
    expect(written).toHaveLength(1);
    expect(outputs(items)[1]).toContain('already connected');
  });

  it('restores the Remote Control state from responses replayed in a persistent session', () => {
    // Arrange
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, { ...options, persistent: true });

    // Act
    protocol.handleMessage({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'command-rc-on-old-1', response: { session_url: 'https://claude.ai/code/session_9' } },
    });

    // Assert
    expect(state.remoteControl).toEqual([{ state: 'connected', url: 'https://claude.ai/code/session_9' }]);
  });

  it('reports a failed Remote Control as an error and clears the state', async () => {
    // Arrange
    const { host, items, written, state } = createHost();
    const protocol = createClaudeProtocol(host, options);

    // Act
    const on = protocol.runCommand!('/rc');
    await flush();
    respond(protocol, written, null, 'Remote Control is not available for this account');
    await on;
    protocol.handleMessage({ type: 'system', subtype: 'bridge_state', state: 'failed', detail: 'network' });

    // Assert
    expect(notes(items)).toEqual([
      'Could not start Remote Control: Remote Control is not available for this account',
      'Remote Control failed: network',
    ]);
    expect(state.remoteControl).toEqual([{ state: 'connecting', url: null }, null, null]);
  });

  it('gives up on a command when Claude Code does not answer', async () => {
    // Arrange
    vi.useFakeTimers();
    const { host, items } = createHost();
    const protocol = createClaudeProtocol(host, options);

    // Act
    const status = protocol.runCommand!('/status');
    await vi.advanceTimersByTimeAsync(COMMAND_TIMEOUT_MS);
    const handled = await status;

    // Assert
    expect(handled).toEqual({ ok: false });
    expect(notes(items)).toEqual(['Could not read the status: No response from Claude Code']);
  });

  it('reports a request that could not be written without waiting for the timeout', async () => {
    // Arrange
    const { host, items, state } = createHost();
    state.writable = false;
    const protocol = createClaudeProtocol(host, options);

    // Act
    await protocol.runCommand!('/permissions');

    // Assert
    expect(notes(items)).toEqual(['Could not read the permission rules: Could not send the request']);
  });

  it('shows the sandbox settings and passes /sandbox off to the app', async () => {
    // Arrange
    const changes: boolean[] = [];
    const { host, items, written } = createHost({ setSandbox: async (enabled) => void changes.push(enabled) });
    const protocol = createClaudeProtocol(host, options);

    // Act
    const status = protocol.runCommand!('/sandbox');
    await flush();
    respond(protocol, written, { supported: true, enabled: true, enabled_in_settings: true, restrictions: {} });
    await status;
    await protocol.runCommand!('/sandbox off');

    // Assert
    expect(written.map((w) => w.request.subtype)).toEqual(['get_sandbox_dialog']);
    expect(outputs(items)[0]).toContain('**Sandbox**: enabled');
    expect(changes).toEqual([false]);
  });

  it('tells how to change the sandbox when the app cannot', async () => {
    // Arrange
    const { host, items, written } = createHost();
    const protocol = createClaudeProtocol(host, options);

    // Act
    await protocol.runCommand!('/sandbox on');

    // Assert
    expect(written).toEqual([]);
    expect(outputs(items)).toEqual(['Change the sandbox with `/sandbox` in the terminal.']);
  });

  it('switches to plan mode and back to the mode before it', async () => {
    // Arrange
    const { host, items, written, state } = createHost();
    const protocol = createClaudeProtocol(host, options);
    protocol.handleMessage({ type: 'system', subtype: 'init', session_id: 's', permissionMode: 'auto' });

    // Act
    const plan = protocol.runCommand!('/plan');
    await flush();
    respond(protocol, written, { mode: 'plan' });
    await plan;
    const off = protocol.runCommand!('/plan off');
    await flush();
    const offRequest = written.at(-1);
    respond(protocol, written, { mode: 'auto' });
    await off;
    await protocol.runCommand!('/plan off');

    // Assert
    expect(offRequest.request).toEqual({ subtype: 'set_permission_mode', mode: 'auto' });
    expect(state.modes).toEqual(['auto', 'plan', 'auto']);
    expect(outputs(items)).toEqual(['Plan mode on. Send `/plan off` to leave it.', 'Left plan mode (`auto`).', 'Not in plan mode.']);
  });

  it('follows permission mode changes reported by Claude Code (ExitPlanMode)', () => {
    // Arrange
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, options);

    // Act
    protocol.handleMessage({ type: 'system', subtype: 'init', session_id: 's', permissionMode: 'plan' });
    protocol.handleMessage({ type: 'system', subtype: 'status', status: null, permissionMode: 'default' });

    // Assert
    expect(state.modes).toEqual(['plan', 'default']);
  });

  it('waits for the previous /plan before deciding /plan off', async () => {
    // Arrange
    const { host, items, written } = createHost();
    const protocol = createClaudeProtocol(host, options);
    protocol.handleMessage({ type: 'system', subtype: 'init', session_id: 's', permissionMode: 'auto' });

    // Act: /plan off を、/plan の応答より前に送る
    const plan = protocol.runCommand!('/plan');
    const off = protocol.runCommand!('/plan off');
    await flush();
    respond(protocol, written, { mode: 'plan' });
    await plan;
    await flush();
    respond(protocol, written, { mode: 'auto' });
    await off;

    // Assert
    expect(written.map((w) => w.request.mode)).toEqual(['plan', 'auto']);
    expect(outputs(items)).toEqual(['Plan mode on. Send `/plan off` to leave it.', 'Left plan mode (`auto`).']);
  });

  it('does not cut the streaming answer when a command is sent during the response', async () => {
    // Arrange
    const { host, items, written } = createHost();
    const protocol = createClaudeProtocol(host, options);
    protocol.handleMessage({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'text' } } });
    protocol.handleMessage({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } } });

    // Act
    const status = protocol.runCommand!('/status');
    await flush();
    respond(protocol, written, { sections: [] });
    await status;
    protocol.handleMessage({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } } });
    protocol.handleMessage({ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello' }] } });

    // Assert
    const answers = items.filter((i) => i.kind === 'text');
    expect(answers).toEqual([{ kind: 'text', text: 'Hello', streaming: false }]);
  });

  it('keeps only an https URL from the Remote Control response', () => {
    // Arrange
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, { ...options, persistent: true });

    // Act
    protocol.handleMessage({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'command-rc-on-x-1', response: { session_url: 'file:///Applications/Calculator.app' } },
    });

    // Assert
    expect(state.remoteControl).toEqual([{ state: 'connected', url: null }]);
  });

  it('runs /rc off only after the connection requested just before it is answered', async () => {
    // Arrange
    const { host, items, written, state } = createHost();
    const protocol = createClaudeProtocol(host, options);

    // Act: /rc off を /rc の応答より前に送る
    const on = protocol.runCommand!('/rc');
    const off = protocol.runCommand!('/rc off');
    await flush();
    const sentBeforeAnswer = written.length;
    respond(protocol, written, { session_url: 'https://claude.ai/code/session_1' });
    await on;
    await flush();
    respond(protocol, written, null);
    await off;

    // Assert
    expect(sentBeforeAnswer).toBe(1);
    expect(written.map((w) => w.request.enabled)).toEqual([true, false]);
    expect(state.remoteControl.at(-1)).toBeNull();
    expect(outputs(items)[1]).toBe('Remote Control disconnected.');
  });

  it('closes a permission card that Claude Code cancelled (answered on another device)', () => {
    // Arrange
    const { host, items } = createHost();
    const protocol = createClaudeProtocol(host, options);
    protocol.handleMessage({ type: 'control_request', request_id: 'p1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} } });
    protocol.handleMessage({ type: 'control_request', request_id: 'p2', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} } });

    // Act
    protocol.handleMessage({ type: 'control_cancel_request', request_id: 'p1' });

    // Assert
    expect(items.map((i) => (i.kind === 'permission' ? i.decision : null))).toEqual(['cancelled', null]);
  });

  it('ignores a late /rc answer that arrives after the request timed out', async () => {
    // Arrange
    vi.useFakeTimers();
    const { host, written, state } = createHost();
    const protocol = createClaudeProtocol(host, options);
    const on = protocol.runCommand!('/rc');
    await vi.advanceTimersByTimeAsync(COMMAND_TIMEOUT_MS);
    await on;
    const late = written[0];

    // Act
    protocol.handleMessage({
      type: 'control_response',
      response: { subtype: 'success', request_id: late.request_id, response: { session_url: 'https://claude.ai/code/session_1' } },
    });

    // Assert
    expect(state.remoteControl).toEqual([{ state: 'connecting', url: null }, null]);
  });

  it('keeps a cancelled permission closed when writing the answer fails', async () => {
    // Arrange
    const { host, items, state } = createHost();
    const protocol = createClaudeProtocol(host, options);
    protocol.handleMessage({ type: 'control_request', request_id: 'p1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} } });
    const card = items[0];
    if (card.kind !== 'permission') throw new Error('expected a permission');
    card.decision = 'deny';
    state.writable = false;

    // Act: 返事を書いている途中に取り下げが届き、書き込みは失敗する
    const answer = protocol.respondPermission(card, 'deny');
    protocol.handleMessage({ type: 'control_cancel_request', request_id: 'p1' });
    await answer;

    // Assert
    expect(card.decision).toBe('cancelled');
  });

  it('reports whether the command succeeded, so the app can hold the messages sent while it ran', async () => {
    // Arrange
    const { host, written } = createHost();
    const protocol = createClaudeProtocol(host, options);

    // Act
    const ok = protocol.runCommand!('/plan');
    await flush();
    respond(protocol, written, { mode: 'plan' });
    const refused = protocol.runCommand!('/plan off');
    await flush();
    respond(protocol, written, null, 'invalid_mode');
    const usage = protocol.runCommand!('/plan please');

    // Assert
    expect([await ok, await refused, await usage]).toEqual([{ ok: true }, { ok: false }, { ok: false }]);
    expect(await protocol.runCommand!('hello')).toBeNull();
  });

  it('applies a /rc off answer from the previous connection that arrives after the replay', () => {
    // Arrange
    const { host, state } = createHost();
    const protocol = createClaudeProtocol(host, { ...options, persistent: true });
    protocol.handleMessage({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'command-rc-on-old-1', response: { session_url: 'https://claude.ai/code/session_9' } },
    });
    protocol.handleMessage({ type: 'beckwell_live' });

    // Act
    protocol.handleMessage({ type: 'control_response', response: { subtype: 'success', request_id: 'command-rc-off-old-2' } });

    // Assert
    expect(state.remoteControl.at(-1)).toBeNull();
  });
});
