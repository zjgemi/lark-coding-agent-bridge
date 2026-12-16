import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDshArgs } from '../../src/agent/dsh/argv.js';
import { DshAdapter } from '../../src/agent/dsh/adapter.js';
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
  patch: string | null;
  env: {
    LARK_CHANNEL?: string;
    LARK_CHANNEL_PROFILE?: string;
    DSH_HOME?: string;
    APP_SECRET?: string;
  };
}

describe('DshAdapter process contract', () => {
  const cleanup: string[] = [];

  afterEach(async () => {
    await Promise.all(
      cleanup.splice(0).map((dir) =>
        rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 }),
      ),
    );
  });

  it('spawns a headless JSON run with the bridge-prefixed prompt on stdin', async () => {
    process.env.APP_SECRET = 'inherited-secret';
    const fake = await createFakeDsh({
      lines: [
        { type: 'session', sessionId: 'session-fresh', cwd: '/tmp' },
        { type: 'text', text: 'hello' },
        {
          type: 'status',
          phase: 'step_end',
          turn: 1,
          step: 1,
          usage: { inputTokens: 12, outputTokens: 4, cacheReadTokens: 2, reasoningTokens: 1 },
        },
        { type: 'final', sessionId: 'session-fresh', reason: { kind: 'completed' }, text: 'hello user' },
      ],
    });
    cleanup.push(fake.dir);
    const cwd = await realpath(fake.dir);

    const adapter = new DshAdapter({
      binary: fake.path,
      profileStateDir: tmpdir(),
      accessMode: 'read-only',
    });
    adapter.setBotIdentity({ openId: 'ou_bot_self', name: 'DshBot' });

    const run = adapter.run({ runId: 'run-fresh', prompt: 'hello from lark', cwd });

    expect(await collect(run.events)).toEqual([
      { type: 'system', threadId: 'session-fresh', cwd: '/tmp' },
      { type: 'text', delta: 'hello' },
      {
        type: 'usage',
        inputTokens: 12,
        outputTokens: 4,
        cachedInputTokens: 2,
        reasoningOutputTokens: 1,
      },
      { type: 'final_text', content: 'hello user' },
      { type: 'done', threadId: 'session-fresh', terminationReason: 'normal' },
    ]);

    const record = (await readRecords(fake.recordPath))[0]!;
    expect(await realpath(record.cwd)).toBe(cwd);
    const patchIndex = record.argv.indexOf('--patch');
    expect(patchIndex).toBeGreaterThan(-1);
    expect(record.argv.slice(0, 2)).toEqual(['headless', '--patch']);
    expect(record.argv).toEqual(
      buildDshArgs({
        accessMode: 'read-only',
        patchPath: record.argv[patchIndex + 1]!,
      }),
    );
    expect(record.argv).not.toContain('hello from lark');
    expect(record.stdin).toContain('lark-channel-bridge 运行约定');
    expect(record.stdin).toContain('ou_bot_self');
    expect(record.stdin).toContain('hello from lark');
    expect(record.env).toMatchObject({ LARK_CHANNEL: '1', APP_SECRET: 'inherited-secret' });
    expect(record.patch).toContain('- id: credentials');
    expect(record.patch).toContain('- id: authorization');
    expect(record.patch).toContain('- id: deepseek-account');
  });

  it('can omit the credential patch and resume a session through --session-id', async () => {
    const fake = await createFakeDsh({
      lines: [
        { type: 'session', sessionId: 'session-old', cwd: '/tmp' },
        { type: 'final', sessionId: 'session-old', reason: { kind: 'completed' }, text: 'ok' },
      ],
    });
    cleanup.push(fake.dir);

    const run = new DshAdapter({
      binary: fake.path,
      profileStateDir: tmpdir(),
      useStoredCredentials: false,
    }).run({
      runId: 'run-resume',
      prompt: 'continue',
      cwd: await realpath(fake.dir),
      threadId: 'session-old',
    });

    expect(await collect(run.events)).toEqual([
      { type: 'system', threadId: 'session-old', cwd: '/tmp' },
      { type: 'final_text', content: 'ok' },
      { type: 'done', threadId: 'session-old', terminationReason: 'normal' },
    ]);

    const record = (await readRecords(fake.recordPath))[0]!;
    const sessionIndex = record.argv.indexOf('--session-id');
    expect(sessionIndex).toBeGreaterThan(-1);
    expect(record.argv[sessionIndex + 1]).toBe('session-old');
    expect(record.argv).not.toContain('--patch');
    expect(record.patch).toBeNull();
  });

  it('retries with a fresh session when the stored session id no longer exists', async () => {
    const fake = await createFakeDsh({
      lines: [
        { type: 'session', sessionId: 'session-new', cwd: '/tmp' },
        { type: 'final', sessionId: 'session-new', reason: { kind: 'completed' }, text: 'fresh' },
      ],
      staleSessionId: 'session-gone',
    });
    cleanup.push(fake.dir);

    const run = new DshAdapter({ binary: fake.path, profileStateDir: tmpdir() }).run({
      runId: 'run-stale',
      prompt: 'continue',
      cwd: await realpath(fake.dir),
      threadId: 'session-gone',
    });

    expect(await collect(run.events)).toEqual([
      { type: 'system', threadId: 'session-new', cwd: '/tmp' },
      { type: 'final_text', content: 'fresh' },
      { type: 'done', threadId: 'session-new', terminationReason: 'normal' },
    ]);

    const records = await readRecords(fake.recordPath);
    expect(records).toHaveLength(2);
    expect(records[0]!.argv).toContain('--session-id');
    expect(records[0]!.argv).toContain('session-gone');
    expect(records[1]!.argv).not.toContain('--session-id');
  });

  it('injects the active bridge profile env and isolates DSH_HOME when requested', async () => {
    const fake = await createFakeDsh({
      lines: [
        { type: 'session', sessionId: 'session-env', cwd: '/tmp' },
        { type: 'final', sessionId: 'session-env', reason: { kind: 'completed' }, text: 'ok' },
      ],
    });
    cleanup.push(fake.dir);

    const run = new DshAdapter({
      binary: fake.path,
      profileStateDir: '/tmp/dsh-profile',
      inheritDshHome: false,
      larkChannel: { profile: 'dsh-dev', rootDir: '/bridge-home' },
    }).run({
      runId: 'run-env',
      prompt: 'profile',
      cwd: await realpath(fake.dir),
    });

    await collect(run.events);
    const record = (await readRecords(fake.recordPath))[0]!;
    expect(record.env).toMatchObject({
      LARK_CHANNEL: '1',
      LARK_CHANNEL_PROFILE: 'dsh-dev',
      DSH_HOME: '/tmp/dsh-profile/dsh-home',
    });
  });

  it('includes stderr when the process exits non-zero before a terminal event', async () => {
    const fake = await createFakeDsh({
      lines: [{ type: 'session', sessionId: 'session-fail', cwd: '/tmp' }],
      stderr: 'boom\n',
      exitCode: 42,
    });
    cleanup.push(fake.dir);

    const run = new DshAdapter({ binary: fake.path, profileStateDir: tmpdir() }).run({
      runId: 'run-fail',
      prompt: 'fail',
      cwd: await realpath(fake.dir),
    });

    expect(await collect(run.events)).toEqual([
      { type: 'system', threadId: 'session-fail', cwd: '/tmp' },
      {
        type: 'error',
        message: 'dsh exited with code 42: boom',
        terminationReason: 'failed',
      },
    ]);
  });

  it('surfaces spawn errors as stream error events', async () => {
    const missing = join(tmpdir(), `missing-dsh-${Date.now()}`);
    const run = new DshAdapter({ binary: missing, profileStateDir: tmpdir() }).run({
      runId: 'run-missing',
      prompt: 'hi',
      cwd: tmpdir(),
    });

    const events = await collect(run.events);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    expect((events[0] as { message?: string }).message).toMatch(
      /failed to spawn dsh|spawn returned no pid|dsh exited with code/,
    );
  });

  it('reports interrupted termination when stopped before final', async () => {
    const fake = await createFakeDsh({
      lines: [{ type: 'session', sessionId: 'session-stop', cwd: '/tmp' }],
      exitDelayMs: 5_000,
    });
    cleanup.push(fake.dir);

    const run = new DshAdapter({
      binary: fake.path,
      profileStateDir: tmpdir(),
      stopGraceMs: 20,
    }).run({
      runId: 'run-stop',
      prompt: 'stop',
      cwd: await realpath(fake.dir),
    });
    const iterator = run.events[Symbol.asyncIterator]();

    expect(await iterator.next()).toEqual({
      done: false,
      value: { type: 'system', threadId: 'session-stop', cwd: '/tmp' },
    });
    expect(await run.waitForExit(10)).toBe(false);
    await run.stop();
    expect(await iterator.next()).toEqual({
      done: false,
      value: {
        type: 'done',
        threadId: 'session-stop',
        terminationReason: 'interrupted',
      },
    });
    await iterator.return?.();
  });

  it('verifies the headless flag surface during availability checks', async () => {
    const good = await createFakeDsh({ lines: [] });
    cleanup.push(good.dir);
    const goodAdapter = new DshAdapter({ binary: good.path, profileStateDir: tmpdir() });
    await expect(goodAdapter.checkAvailability()).resolves.toEqual({
      ok: true,
      version: '0.3.0-rc.2',
    });

    const bad = await createFakeDsh({ lines: [], helpBody: 'Usage: dsh [options]' });
    cleanup.push(bad.dir);
    const badAdapter = new DshAdapter({ binary: bad.path, profileStateDir: tmpdir() });
    await expect(badAdapter.checkAvailability()).resolves.toMatchObject({
      ok: false,
      diagnostic: { code: 'agent-headless-unsupported', agentId: 'dsh' },
    });
  });

  it('requires cwd to be resolved by policy before spawning', () => {
    expect(() =>
      new DshAdapter({ binary: 'unused', profileStateDir: tmpdir() }).run({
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

async function createFakeDsh(options: {
  lines: unknown[];
  stderr?: string;
  exitCode?: number;
  exitDelayMs?: number;
  staleSessionId?: string;
  helpBody?: string;
}): Promise<FakeBinary> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-adapter-test-'));
  const path = join(dir, 'fake-dsh.mjs');
  const recordPath = join(dir, 'records.ndjson');
  const helpBody =
    options.helpBody ??
    [
      'Usage: dsh --profile headless [options] [task...]',
      '  --json',
      '  --session-id <id>',
      '  --permission-mode <preset>',
      '  --approval-policy ask|never',
    ].join('\n');
  await writeFile(
    path,
    [
      '#!/usr/bin/env node',
      'import { appendFileSync, readFileSync } from "node:fs";',
      'const argv = process.argv.slice(2);',
      'if (argv.includes("--help")) { process.stdout.write(' + JSON.stringify(helpBody) + '); process.exit(0); }',
      'if (argv.includes("--version")) { console.log("0.3.0-rc.2"); process.exit(0); }',
      'let stdin = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (chunk) => { stdin += chunk; });',
      'process.stdin.on("end", () => {',
      '  const patchIndex = argv.indexOf("--patch");',
      '  const patch = patchIndex > -1 ? readFileSync(argv[patchIndex + 1], "utf8") : null;',
      '  appendFileSync(' + JSON.stringify(recordPath) + ', JSON.stringify({',
      '    argv,',
      '    cwd: process.cwd(),',
      '    stdin,',
      '    patch,',
      '    env: {',
      '      LARK_CHANNEL: process.env.LARK_CHANNEL,',
      '      LARK_CHANNEL_PROFILE: process.env.LARK_CHANNEL_PROFILE,',
      '      DSH_HOME: process.env.DSH_HOME,',
      '      APP_SECRET: process.env.APP_SECRET,',
      '    },',
      '  }) + "\\n");',
      `  const staleSessionId = ${JSON.stringify(options.staleSessionId ?? null)};`,
      '  const sessionIndex = argv.indexOf("--session-id");',
      '  const sessionId = sessionIndex > -1 ? argv[sessionIndex + 1] : undefined;',
      '  if (staleSessionId && sessionId === staleSessionId) {',
      '    console.log(JSON.stringify({ type: "error", message: `session "${sessionId}" does not exist; omit --session-id to start a new Session` }));',
      '    process.stderr.write(`dsh: session "${sessionId}" does not exist\\n`);',
      '    process.exit(1);',
      '  }',
      `  const lines = ${JSON.stringify(options.lines)};`,
      '  for (const line of lines) console.log(JSON.stringify(line));',
      options.stderr ? `  process.stderr.write(${JSON.stringify(options.stderr)});` : '',
      `  setTimeout(() => process.exit(${options.exitCode ?? 0}), ${options.exitDelayMs ?? 0});`,
      '});',
    ]
      .filter(Boolean)
      .join('\n'),
    'utf8',
  );
  await chmod(path, 0o755);
  return { path, dir, recordPath };
}

async function readRecords(path: string): Promise<Recorded[]> {
  const raw = await readFile(path, 'utf8');
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Recorded);
}
