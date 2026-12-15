import { describe, expect, it } from 'vitest';
import { buildAntigravityArgs } from '../../../src/agent/antigravity/argv.js';

describe('Antigravity argv contract', () => {
  it('builds a stream-json bidirectional run with -p= and full permissions', () => {
    expect(buildAntigravityArgs({ accessMode: 'full' })).toEqual([
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '-p=',
      '--dangerously-skip-permissions',
    ]);
  });

  it('never puts user prompt text in argv (prompt travels via stdin NDJSON)', () => {
    const args = buildAntigravityArgs({ accessMode: 'full' });
    expect(args).not.toContain('--print');
    expect(args.every((arg) => !arg.includes('<bridge_context>'))).toBe(true);
  });

  it('maps workspace and read-only access modes to --mode flags', () => {
    expect(buildAntigravityArgs({ accessMode: 'workspace' })).toEqual([
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '-p=',
      '--mode',
      'accept-edits',
    ]);
    expect(buildAntigravityArgs({ accessMode: 'read-only' })).toEqual([
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '-p=',
      '--mode',
      'plan',
    ]);
  });

  it('resumes an existing conversation via --resume', () => {
    const args = buildAntigravityArgs({
      accessMode: 'full',
      threadId: '4fd32446-d324-43f0-b806-e1e8c1ef6f64',
    });
    const idx = args.indexOf('--resume');
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe('4fd32446-d324-43f0-b806-e1e8c1ef6f64');
  });

  it('forwards --model and --settings when configured', () => {
    const args = buildAntigravityArgs({
      accessMode: 'full',
      model: 'gemini-4-hydrogen-high',
      settingsPath: '/tmp/agy-settings.json',
    });
    expect(args.slice(args.indexOf('--settings'), args.indexOf('--settings') + 2)).toEqual([
      '--settings',
      '/tmp/agy-settings.json',
    ]);
    expect(args.slice(args.indexOf('--model'), args.indexOf('--model') + 2)).toEqual([
      '--model',
      'gemini-4-hydrogen-high',
    ]);
  });
});
