// Claude Code の対話画面だけのコマンド (/remote-control、/sandbox、/status、/permissions、/plan) を、
// stream-json の control_request で代わりに行う。stream-json にメッセージとして送ると
// 「isn't available in this environment」としか返らない (2.1.333 で確認)。
// ここは入力の解釈と応答の Markdown の組み立てだけ。送受信は claude.ts
import type { SlashCommand } from './types.ts';

export type HostCommandName = 'remote-control' | 'sandbox' | 'status' | 'permissions' | 'plan';
export type HostCommand = { name: HostCommandName; args: string };

export const CLAUDE_HOST_COMMANDS: SlashCommand[] = [
  { name: 'remote-control', description: 'Continue this session from claude.ai or the Claude app (off to disconnect)', argumentHint: '[name|off]' },
  { name: 'rc', description: 'Alias of /remote-control', argumentHint: '[name|off]' },
  { name: 'sandbox', description: 'Show the sandbox settings (on / off to change them)', argumentHint: '[on|off]' },
  { name: 'status', description: 'Show the version, session, account, model and MCP servers', argumentHint: '' },
  { name: 'permissions', description: 'List the permission rules', argumentHint: '' },
  { name: 'plan', description: 'Switch to plan mode (off to go back)', argumentHint: '[off]' },
];

const ALIASES: Record<string, HostCommandName> = {
  'remote-control': 'remote-control',
  rc: 'remote-control',
  sandbox: 'sandbox',
  status: 'status',
  permissions: 'permissions',
  plan: 'plan',
};

// 先頭が /<名前> のメッセージのうち、ここで扱うもの。1 行目だけを見る (2 行目以降があるものは普通のメッセージ)
export function parseHostCommand(text: string): HostCommand | null {
  const match = text.trim().match(/^\/([\w:.-]+)(?:[ \t]+([^\n]*))?$/);
  if (!match) return null;
  const name = Object.hasOwn(ALIASES, match[1]) ? ALIASES[match[1]] : undefined;
  return name ? { name, args: (match[2] ?? '').trim() } : null;
}

export const OFF_WORDS = new Set(['off', 'disable', 'disconnect', 'stop']);
export const ON_WORDS = new Set(['on', 'enable']);

// Markdown の記号を文字として出す
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\`*_{}[\]()<>#+\-.!|~]/g, '\\$&');
}

// コードスパン。中のバッククォートより長い並びで囲む
export function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text.replace(/\n/g, ' ')}${pad}${fence}`;
}

// Remote Control の URL として受け付けるのは https だけ (ヘッダーのボタンがそのまま開くので、応答の値を他の形で開かせない)
export function httpsUrl(value: unknown): string | null {
  return typeof value === 'string' && /^https:\/\/[^\s<>()]+$/.test(value) ? value : null;
}

function link(url: string): string {
  return httpsUrl(url) ? `[${escapeMarkdown(url)}](${url})` : codeSpan(url);
}

export function formatRemoteControl(response: any, already: boolean): string {
  const url = typeof response?.session_url === 'string' ? response.session_url : '';
  const lines = [already ? '**Remote Control** is already connected.' : '**Remote Control** is connected.'];
  if (url) lines.push('', `Continue this session at ${link(url)}`);
  lines.push('', 'Send `/remote-control off` to disconnect.');
  return lines.join('\n');
}

function list(label: string, values: unknown): string[] {
  const items = Array.isArray(values) ? values.filter((v) => typeof v === 'string' && v) : [];
  if (items.length === 0) return [];
  return [`- ${label}: ${items.map((v) => codeSpan(v)).join(', ')}`];
}

export function formatSandbox(dialog: any, canChange: boolean): string {
  if (dialog?.supported === false) return '**Sandbox** is not supported on this platform.';
  const enabled = Boolean(dialog?.enabled);
  const lines = [`**Sandbox**: ${enabled ? 'enabled' : 'disabled'}${dialog?.mode ? ` (${escapeMarkdown(String(dialog.mode))})` : ''}`];
  if (dialog?.enabled_in_settings !== undefined && Boolean(dialog.enabled_in_settings) !== enabled) {
    lines.push('', `The settings say ${dialog.enabled_in_settings ? 'enabled' : 'disabled'}; the session has not picked it up yet.`);
  }
  if (dialog?.locked) lines.push('', 'Locked by a managed policy.');
  const restrictions = dialog?.restrictions ?? {};
  const details = [
    ...list('Deny read', restrictions.fs_deny_read),
    ...list('Allow read', restrictions.fs_allow_read),
    ...list('Allow write', restrictions.fs_allow_write),
    ...list('Deny write', restrictions.fs_deny_write),
    ...list('Allowed domains', restrictions.network_allowed_domains),
    ...list('Denied domains', restrictions.network_denied_domains),
    ...list('Excluded commands', dialog?.excluded_commands),
    ...list('Errors', dialog?.dependencies?.errors),
    ...list('Warnings', dialog?.dependencies?.warnings),
  ];
  if (enabled && details.length > 0) lines.push('', ...details);
  if (canChange) lines.push('', `Send \`/sandbox ${enabled ? 'off' : 'on'}\` to ${enabled ? 'disable' : 'enable'} it.`);
  return lines.join('\n');
}

export function formatStatus(status: any): string {
  const sections: any[] = Array.isArray(status?.sections) ? status.sections : [];
  const parts = sections.map((section) => {
    const rows: any[] = Array.isArray(section?.rows) ? section.rows : [];
    return [
      `**${escapeMarkdown(String(section?.title ?? ''))}**`,
      '',
      // 値はコードスパンにする (URL のような値を、Markdown が自動でリンクにしないように)
      ...rows.map((row) => `- ${escapeMarkdown(String(row?.label ?? ''))}: ${codeSpan(String(row?.value ?? ''))}`),
    ].join('\n');
  });
  return parts.length > 0 ? parts.join('\n\n') : 'No status was returned.';
}

const BEHAVIORS = ['allow', 'ask', 'deny'] as const;

export function formatPermissionRules(response: any, mode: string | null): string {
  const rules: any[] = Array.isArray(response?.state?.rules) ? response.state.rules : [];
  const lines = [`**Permissions**${mode ? ` (mode: ${escapeMarkdown(mode)})` : ''}`];
  for (const behavior of BEHAVIORS) {
    const matched = rules.filter((rule) => rule?.behavior === behavior && typeof rule.rule === 'string');
    if (matched.length === 0) continue;
    lines.push('', `${behavior[0].toUpperCase()}${behavior.slice(1)}:`, '');
    for (const rule of matched) {
      lines.push(`- ${codeSpan(rule.rule)}${rule.source ? ` (${escapeMarkdown(String(rule.source))})` : ''}`);
    }
  }
  if (rules.length === 0) lines.push('', 'No permission rules.');
  lines.push('', 'Edit the rules in the settings files (`/permissions` in the terminal).');
  return lines.join('\n');
}
