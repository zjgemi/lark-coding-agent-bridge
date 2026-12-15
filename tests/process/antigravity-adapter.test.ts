import { chmod, mkdtemp, realpath, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AntigravityAdapter } from '../../src/agent/antigravity/adapter.js';
import { buildAntigravityArgs } from '../../src/agent/antigravity/argv.js';
import type { AgentEvent } from '../../src/agent/types.js';

interface FakeBinary {
  path: string;
  dir: string;
  recordPath: string;
}

interface Recorded {
  argv: string[];
  cwd: string;
  stdin: string;
  env: {
    LARK_CHANNEL?: string;
    LARK_CHANNEL_PROFILE?: string;
    APP_SECRET?: string;
  };
}

describe('AntigravityAdapter process contract', () => {
  const cleanup: string[] = [];

  afterEach(async () => {
    await Promise.all(
      cleanup.splice(0).map((dir) =>
        rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }),
      ),
    );
  });

  it('spawns a stream-json run with bridge-prefixed JSON prompt on stdin', async () => {
    process.env.APP_SECRET = 'inherited-secret';
    const fake = await createFakeAntigravity({
      lines: [
        { event: 'init', conversation_id: 'conv-fresh', init: { cwd: '/tmp' } },
        {
          event: 'step_update',
          step_update: {
            conversation_id: 'conv-fresh',
            step_index: 1,
            state: 'ACTIVE',
            step_type: 'agent_response',
            text_delta: 'hello',
          },
        },
        {
          event: 'result',
          result: {
            conversation_id: 'conv-fresh',
            status: 'SUCCESS',
            response: 'hello user',
            usage: { input_tokens: 12, output_tokens: 4, cache_read_tokens: 2, thinking_tokens: 1 },
          },
        },
      ],
    });
    cleanup.push(fake.dir);
    const cwd = await realpath(fake.dir);

    const adapter = new AntigravityAdapter({
      binary: fake.path,
      accessMode: 'read-only',
    });
    adapter.setBotIdentity({ openId: 'ou_bot_self', name: 'AgyBot' });

    const run = adapter.run({
      runId: 'run-fresh',
      prompt: 'hello from lark',
      cwd,
    });

    expect(run.runId).toBe('run-fresh');
    expect(await collect(run.events)).toEqual([
      { type: 'system', threadId: 'conv-fresh', cwd: '/tmp' },
      { type: 'text', delta: 'hello' },
      {
        type: 'usage',
        inputTokens: 12,
        outputTokens: 4,
        cachedInputTokens: 2,
        reasoningOutputTokens: 1,
      },
      { type: 'final_text', content: 'hello user' },
      { type: 'done', threadId: 'conv-fresh', terminationReason: 'normal' },
    ]);

    const record = await readRecord(fake.recordPath);
    expect(await realpath(record.cwd)).toBe(cwd);
    expect(record.argv).toEqual(buildAntigravityArgs({ accessMode: 'read-only' }));
    expect(record.argv).not.toContain('hello from lark');

    const stdinLine = JSON.parse(record.stdin.trim()) as {
      event?: string;
      message?: { content?: string };
    };
    expect(stdinLine.event).toBe('user');
    expect(stdinLine.message?.content).toContain('lark-channel-bridge 运行约定');
    expect(stdinLine.message?.content).toContain('ou_bot_self');
    expect(stdinLine.message?.content).toContain('hello from lark');
    expect(record.env).toMatchObject({ LARK_CHANNEL: '1', APP_SECRET: 'inherited-secret' });
  });

  it('resumes an existing conversation id through --resume', async () => {
    const fake = await createFakeAntigravity({
      lines: [
        { event: 'init', conversation_id: 'conv-old' },
        { event: 'result', result: { conversation_id: 'conv-old', status: 'SUCCESS', response: 'ok' } },
      ],
    });
    cleanup.push(fake.dir);
    const cwd = await realpath(fake.dir);

    const run = new AntigravityAdapter({ binary: fake.path }).run({
      runId: 'run-resume',
      prompt: 'continue',
      cwd,
      threadId: 'conv-old',
      model: 'gemini-4-hydrogen-high',
    });

    expect(await collect(run.events)).toEqual([
      { type: 'system', threadId: 'conv-old' },
      { type: 'final_text', content: 'ok' },
      { type: 'done', threadId: 'conv-old', terminationReason: 'normal' },
    ]);

    const record = await readRecord(fake.recordPath);
    const resumeIdx = record.argv.indexOf('--resume');
    expect(resumeIdx).toBeGreaterThan(-1);
    expect(record.argv[resumeIdx + 1]).toBe('conv-old');
    const modelIdx = record.argv.indexOf('--model');
    expect(modelIdx).toBeGreaterThan(-1);
    expect(record.argv[modelIdx + 1]).toBe('gemini-4-hydrogen-high');
  });

  it('injects the active bridge profile env and forwards settingsPath', async () => {
    const fake = await createFakeAntigravity({
      lines: [{ event: 'result', result: { status: 'SUCCESS', response: 'ok' } }],
    });
    cleanup.push(fake.dir);

    const run = new AntigravityAdapter({
      binary: fake.path,
      settingsPath: '/tmp/custom-agy.json',
      larkChannel: { profile: 'agy-dev', rootDir: '/bridge-home' },
    }).run({
      runId: 'run-profile-env',
      prompt: 'profile',
      cwd: await realpath(fake.dir),
    });

    await collect(run.events);
    const record = await readRecord(fake.recordPath);
    expect(record.env).toMatchObject({
      LARK_CHANNEL: '1',
      LARK_CHANNEL_PROFILE: 'agy-dev',
    });
    expect(record.argv).toContain('--settings');
    expect(record.argv).toContain('/tmp/custom-agy.json');
  });

  it('includes stderr when the process exits non-zero before a terminal event', async () => {
    const fake = await createFakeAntigravity({
      lines: [{ event: 'init', conversation_id: 'conv-fail' }],
      stderr: 'boom\n',
      exitCode: 42,
    });
    cleanup.push(fake.dir);

    const run = new AntigravityAdapter({ binary: fake.path }).run({
      runId: 'run-fail',
      prompt: 'fail',
      cwd: await realpath(fake.dir),
    });

    expect(await collect(run.events)).toEqual([
      { type: 'system', threadId: 'conv-fail' },
      {
        type: 'error',
        message: 'antigravity exited with code 42: boom',
        terminationReason: 'failed',
      },
    ]);
  });

  it('surfaces spawn errors as stream error events', async () => {
    const missing = join(tmpdir(), `missing-agy-${Date.now()}`);
    const run = new AntigravityAdapter({ binary: missing }).run({
      runId: 'run-missing',
      prompt: 'hi',
      cwd: tmpdir(),
    });

    const events = await collect(run.events);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    expect((events[0] as { message?: string }).message).toMatch(
      /failed to spawn antigravity|spawn returned no pid|antigravity exited with code/,
    );
  });

  it('reports interrupted termination when stopped before result', async () => {
    const fake = await createFakeAntigravity({
      lines: [{ event: 'init', conversation_id: 'conv-stop' }],
      exitDelayMs: 5_000,
    });
    cleanup.push(fake.dir);

    const run = new AntigravityAdapter({
      binary: fake.path,
      stopGraceMs: 20,
    }).run({
      runId: 'run-stop',
      prompt: 'stop',
      cwd: await realpath(fake.dir),
    });
    const iterator = run.events[Symbol.asyncIterator]();

    expect(await iterator.next()).toEqual({
      done: false,
      value: { type: 'system', threadId: 'conv-stop' },
    });
    expect(await run.waitForExit(10)).toBe(false);
    await run.stop();
    expect(await iterator.next()).toEqual({
      done: false,
      value: { type: 'done', threadId: 'conv-stop', terminationReason: 'interrupted' },
    });
    await iterator.return?.();
  });

  it('requires cwd to be resolved by policy before spawning', () => {
    expect(() =>
      new AntigravityAdapter({ binary: 'unused' }).run({
        runId: 'run-no-cwd',
        prompt: 'hi',
      }),
    ).toThrow(/cwd is required/);
  });
});

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

async function createFakeAntigravity(options: {
  lines: unknown[];
  stderr?: string;
  exitCode?: number;
  exitDelayMs?: number;
}): Promise<FakeBinary> {
  const dir = await mkdtemp(join(tmpdir(), 'agy-adapter-test-'));
  const path = join(dir, 'fake-agy.mjs');
  const recordPath = join(dir, 'argv.json');
  await writeFile(
    path,
    [
      '#!/usr/bin/env node',
      'import { writeFileSync } from "node:fs";',
      'let stdin = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (chunk) => { stdin += chunk; });',
      'process.stdin.on("end", () => {',
      '  const argv = process.argv.slice(2);',
      `  writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({`,
      '    argv,',
      '    cwd: process.cwd(),',
      '    stdin,',
      '    env: {',
      '      LARK_CHANNEL: process.env.LARK_CHANNEL,',
      '      LARK_CHANNEL_PROFILE: process.env.LARK_CHANNEL_PROFILE,',
      '      APP_SECRET: process.env.APP_SECRET,',
      '    },',
      '  }));',
      `  const lines = ${JSON.stringify(options.lines)};`,
      '  for (const line of lines) console.log(JSON.stringify(line));',
      options.stderr ? `  process.stderr.write(${JSON.stringify(options.stderr)});` : '',
      `  setTimeout(() => process.exit(${options.exitCode ?? 0}), ${options.exitDelayMs ?? 0});`,
      '});',
    ].filter(Boolean).join('\n'),
    'utf8',
  );
  await chmod(path, 0o755);
  return { path, dir, recordPath };
}

async function readRecord(path: string): Promise<Recorded> {
  return JSON.parse(await readFile(path, 'utf8')) as Recorded;
}
