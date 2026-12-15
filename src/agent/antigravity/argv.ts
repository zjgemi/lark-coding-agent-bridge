import type { AccessMode } from '../../config/permissions';

export interface BuildAntigravityArgsInput {
  /**
   * Policy access mode mapped to `agy` CLI flags:
   * - `full` -> `--dangerously-skip-permissions`
   * - `workspace` -> `--mode accept-edits`
   * - `read-only` -> `--mode plan`
   */
  accessMode: AccessMode;
  /** Existing Antigravity conversation id to resume; omitted starts a new conversation. */
  threadId?: string;
  /** Forwarded to `--model`. Omitted leaves Antigravity on its configured default. */
  model?: string;
  /** Optional path or inline JSON passed to `--settings`. */
  settingsPath?: string;
}

/**
 * Build argv for one one-shot Antigravity (`agy`) run.
 *
 * Prompts are passed as a single NDJSON line over stdin (`--input-format stream-json`),
 * never via argv, so `<bridge_context>` XML and long prompts cannot be mangled by
 * shells (such as `cmd.exe` shims on Windows) or hit argv size limits.
 *
 * `-p=` uses an empty print prompt value without consuming the following flag, while
 * `--input-format stream-json` reads the actual user turn from stdin.
 */
export function buildAntigravityArgs(input: BuildAntigravityArgsInput): string[] {
  const args = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '-p=',
    ...accessModeFlags(input.accessMode),
  ];
  if (input.settingsPath) {
    args.push('--settings', input.settingsPath);
  }
  if (input.model) {
    args.push('--model', input.model);
  }
  if (input.threadId) {
    args.push('--resume', input.threadId);
  }
  return args;
}

function accessModeFlags(accessMode: AccessMode): string[] {
  switch (accessMode) {
    case 'full':
      return ['--dangerously-skip-permissions'];
    case 'workspace':
      return ['--mode', 'accept-edits'];
    case 'read-only':
      return ['--mode', 'plan'];
  }
}
