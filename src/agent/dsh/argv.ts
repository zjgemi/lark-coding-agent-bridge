import type { AccessMode } from '../../config/permissions';

/** The permission preset names shipped by the DSH headless profile. */
export type DshPermissionMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export interface BuildDshArgsInput {
  /** Bridge policy access mode, mapped to a DSH permission preset. */
  accessMode: AccessMode;
  /** Existing DSH session id to resume; omitted starts a fresh session. */
  threadId?: string;
  /**
   * Optional temp YAML overlay applied by the DSH launcher. It must stay
   * before the app arguments: the launcher stops parsing its own flags at the
   * first argument it does not recognize (`--json`), so a later `--patch`
   * would be handed to the headless app and rejected.
   */
  patchPath?: string;
}

export function dshPermissionModeForAccess(access: AccessMode): DshPermissionMode {
  switch (access) {
    case 'read-only':
      return 'read-only';
    case 'workspace':
      return 'workspace-write';
    case 'full':
      return 'danger-full-access';
  }
}

/**
 * Build argv for one one-shot DSH run.
 *
 * The prompt is NOT part of argv: `-` makes headless read the task from stdin,
 * which keeps every `<bridge_context>` character away from the shell (the same
 * reason the other adapters pipe the prompt).
 *
 * Headless has no live approval channel, so `--approval-policy never` is
 * explicit: the sandbox still enforces the selected preset, but a tool call
 * that would need human approval is denied instead of waiting forever.
 */
export function buildDshArgs(input: BuildDshArgsInput): string[] {
  const args = ['headless'];
  if (input.patchPath) {
    args.push('--patch', input.patchPath);
  }
  args.push('--json');
  if (input.threadId) {
    args.push('--session-id', input.threadId);
  }
  args.push('--permission-mode', dshPermissionModeForAccess(input.accessMode));
  args.push('--approval-policy', 'never');
  args.push('-');
  return args;
}
