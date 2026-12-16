import { describe, expect, it } from 'vitest';
import {
  buildDshArgs,
  dshPermissionModeForAccess,
} from '../../../src/agent/dsh/argv.js';

describe('buildDshArgs', () => {
  it('maps every bridge access mode to the matching DSH permission preset', () => {
    expect(dshPermissionModeForAccess('read-only')).toBe('read-only');
    expect(dshPermissionModeForAccess('workspace')).toBe('workspace-write');
    expect(dshPermissionModeForAccess('full')).toBe('danger-full-access');
  });

  it('builds a headless JSON run that reads the task from stdin', () => {
    expect(buildDshArgs({ accessMode: 'workspace' })).toEqual([
      'headless',
      '--json',
      '--permission-mode',
      'workspace-write',
      '--approval-policy',
      'never',
      '-',
    ]);
  });

  it('resumes a session and passes the launcher patch before the app arguments', () => {
    expect(
      buildDshArgs({
        accessMode: 'full',
        threadId: 'session-abc',
        patchPath: '/tmp/lark-dsh-1/patch.yml',
      }),
    ).toEqual([
      'headless',
      '--patch',
      '/tmp/lark-dsh-1/patch.yml',
      '--json',
      '--session-id',
      'session-abc',
      '--permission-mode',
      'danger-full-access',
      '--approval-policy',
      'never',
      '-',
    ]);
  });

  it('keeps the prompt out of argv', () => {
    const args = buildDshArgs({ accessMode: 'read-only', threadId: 'session-abc' });
    expect(args).not.toContain('--model');
    expect(args[args.length - 1]).toBe('-');
  });
});
