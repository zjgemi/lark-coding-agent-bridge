import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { AccessMode } from '../../config/permissions';
import { log } from '../../core/logger';
import { mergeProcessEnv, spawnProcess, type SpawnedProcessByStdio } from '../../platform/spawn';
import { SpawnFailed } from '../../runtime/errors';
import { prefixBridgeSystemPrompt } from '../bridge-system-prompt';
import { buildLarkChannelEnv, type LarkChannelEnvContext } from '../lark-channel-env';
import {
  AgentPreflightError,
  checkAgentAvailability,
  type AgentAvailability,
  type AgentPreflightDiagnostic,
} from '../preflight';
import type {
  AgentAdapter,
  AgentBotIdentity,
  AgentEvent,
  AgentRun,
  AgentRunOptions,
} from '../types';
import { buildDshArgs } from './argv';
import { DshJsonlTranslator, type DshFinishReason } from './jsonl';

const DISPLAY_NAME = 'DeepSeek Harness';

/** The headless flags the adapter builds every invocation around. */
const REQUIRED_HEADLESS_FLAGS = [
  '--json',
  '--session-id',
  '--permission-mode',
  '--approval-policy',
] as const;
const HEADLESS_PROBE_TIMEOUT_MS = 15_000;

/**
 * Restores DSH's stored sign-in for this headless run. The shipped headless
 * profile disables the credential store so unattended scripts use launch-time
 * credentials; the bridge is a trusted local supervisor and reuses the user's
 * DSH sign-in the same way the other adapters reuse each CLI's own login.
 */
const STORED_CREDENTIALS_PATCH = [
  '- id: credentials',
  '  disabled: false',
  '- id: authorization',
  '  disabled: false',
  '- id: deepseek-account',
  '  disabled: false',
  '',
].join('\n');

export interface DshAdapterOptions {
  binary: string;
  profileStateDir: string;
  /**
   * `DSH_HOME` to hand the child. Unset inherits the user's own `$DSH_HOME`
   * (default `~/.dsh`) so existing sessions, settings and credentials are
   * reused unless {@link inheritDshHome} is explicitly false, in which case
   * the profile gets its own home under the profile state directory.
   */
  dshHome?: string;
  inheritDshHome?: boolean;
  /** Re-enable DSH's stored credentials for each run. Default true. */
  useStoredCredentials?: boolean;
  /** Adapter-level default access mode; per-run policy overrides it. */
  accessMode?: AccessMode;
  stopGraceMs?: number;
  larkChannel?: LarkChannelEnvContext;
}

type DshChild = SpawnedProcessByStdio<Writable, Readable, Readable>;

interface DshProcess {
  child: DshChild;
  stderrChunks: Buffer[];
  runtimeError: Error | null;
}

interface EventStreamParams {
  first: DshProcess;
  firstSessionId: string | undefined;
  spawnAttempt: (sessionId: string | undefined) => DshProcess;
  getStopReason: () => DshFinishReason | undefined;
  cleanup: () => void;
}

export class DshAdapter implements AgentAdapter {
  readonly id = 'dsh';
  readonly displayName = DISPLAY_NAME;

  private readonly binary: string;
  private readonly profileStateDir: string;
  private readonly dshHome: string | undefined;
  private readonly inheritDshHome: boolean;
  private readonly useStoredCredentials: boolean;
  private readonly accessMode: AccessMode;
  private readonly defaultStopGraceMs: number;
  private readonly larkChannel: LarkChannelEnvContext | undefined;
  private botIdentity: AgentBotIdentity | undefined;
  /** Once the headless surface is confirmed, later runs skip the probe. */
  private headlessSurfaceOk = false;

  constructor(opts: DshAdapterOptions) {
    this.binary = opts.binary;
    this.profileStateDir = opts.profileStateDir;
    this.dshHome = opts.dshHome;
    this.inheritDshHome = opts.inheritDshHome !== false;
    this.useStoredCredentials = opts.useStoredCredentials !== false;
    this.accessMode = opts.accessMode ?? 'full';
    this.defaultStopGraceMs = opts.stopGraceMs ?? 5000;
    this.larkChannel = opts.larkChannel;
  }

  setBotIdentity(identity: AgentBotIdentity): void {
    this.botIdentity = identity;
  }

  async isAvailable(): Promise<boolean> {
    return (await this.checkAvailability()).ok;
  }

  async checkAvailability(): Promise<AgentAvailability> {
    const base = await checkAgentAvailability({
      agentId: 'dsh',
      agentName: DISPLAY_NAME,
      command: this.binary,
      binaryPath: this.binary,
    });
    if (!base.ok) return base;
    if (this.headlessSurfaceOk) return base;
    const surface = await probeHeadlessSurface(this.binary);
    if (!surface.ok) return surface;
    this.headlessSurfaceOk = true;
    return base;
  }

  async prepareRun(): Promise<void> {
    const availability = await this.checkAvailability();
    if (!availability.ok) {
      throw new SpawnFailed(
        'dsh binary check failed',
        availability.error,
        availability.diagnostic.code,
        availability.diagnostic,
      );
    }
  }

  run(opts: AgentRunOptions): AgentRun {
    if (!opts.cwd) {
      throw new Error('cwd is required for DshAdapter.run');
    }
    const cwd = opts.cwd;

    const accessMode = opts.accessMode ?? this.accessMode;
    const patch = this.useStoredCredentials ? writeCredentialPatch() : undefined;
    const envOverrides: NodeJS.ProcessEnv = buildLarkChannelEnv(this.larkChannel);
    if (this.dshHome) {
      envOverrides.DSH_HOME = this.dshHome;
    } else if (!this.inheritDshHome) {
      envOverrides.DSH_HOME = join(this.profileStateDir, 'dsh-home');
    }
    const env = mergeProcessEnv(process.env, envOverrides);

    let currentChild: DshProcess | undefined;
    let stopReason: DshFinishReason | undefined;
    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      patch?.cleanup();
    };

    const spawnAttempt = (sessionId: string | undefined): DshProcess => {
      const args = buildDshArgs({
        accessMode,
        ...(sessionId ? { threadId: sessionId } : {}),
        ...(patch ? { patchPath: patch.path } : {}),
      });
      const child = spawnProcess(this.binary, args, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      }) as DshChild;

      log.info('agent', 'spawn', {
        pid: child.pid ?? null,
        cwd,
        agent: 'dsh',
        hasThread: Boolean(sessionId),
        promptChars: opts.prompt.length,
        accessMode,
      });

      const proc: DshProcess = { child, stderrChunks: [], runtimeError: null };
      let stderrBuffer = '';
      child.stderr.on('data', (chunk: Buffer) => {
        proc.stderrChunks.push(chunk);
        stderrBuffer += chunk.toString('utf8');
        let nl = stderrBuffer.indexOf('\n');
        while (nl !== -1) {
          const line = stderrBuffer.slice(0, nl);
          stderrBuffer = stderrBuffer.slice(nl + 1);
          if (line.trim()) log.warn('agent', 'stderr', { line });
          if (isWindowsCommandNotFoundLine(line)) {
            proc.runtimeError = new Error(`failed to spawn dsh: ${line.trim()}`);
            child.stdout.destroy();
            child.kill();
          }
          nl = stderrBuffer.indexOf('\n');
        }
      });

      child.on('error', (err) => {
        proc.runtimeError = err;
      });
      child.on('exit', (code, signal) => {
        log.info('agent', 'exit', { pid: child.pid ?? null, code, signal });
      });
      child.stdin.on('error', (err) => {
        log.warn('agent', 'stdin-error', { message: err.message });
      });
      child.stdin.end(prefixBridgeSystemPrompt(opts.prompt, this.botIdentity), 'utf8');

      currentChild = proc;
      return proc;
    };

    const first = spawnAttempt(opts.threadId);
    const stopGraceMs = opts.stopGraceMs ?? this.defaultStopGraceMs;

    return {
      runId: opts.runId,
      events: createEventStream({
        first,
        firstSessionId: opts.threadId,
        spawnAttempt,
        getStopReason: () => stopReason,
        cleanup,
      }),
      async stop() {
        const proc = currentChild;
        if (!proc) return;
        const child = proc.child;
        if (child.exitCode !== null || child.signalCode !== null) return;
        stopReason = 'interrupted';
        log.info('agent', 'stop-sigterm', { pid: child.pid ?? null, graceMs: stopGraceMs });
        child.kill('SIGTERM');
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              log.warn('agent', 'stop-sigkill', {
                pid: child.pid ?? null,
                graceMs: stopGraceMs,
                reason: 'grace-period-expired',
              });
              child.kill('SIGKILL');
            }
            resolve();
          }, stopGraceMs);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      },
      waitForExit(timeoutMs: number): Promise<boolean> {
        const proc = currentChild;
        if (!proc) return Promise.resolve(true);
        const child = proc.child;
        if (child.exitCode !== null || child.signalCode !== null) {
          return Promise.resolve(true);
        }
        return new Promise<boolean>((resolve) => {
          const onExit = (): void => {
            clearTimeout(timer);
            resolve(true);
          };
          const timer = setTimeout(() => {
            child.removeListener('exit', onExit);
            resolve(false);
          }, timeoutMs);
          child.once('exit', onExit);
        });
      },
    };
  }
}

async function* createEventStream(params: EventStreamParams): AsyncGenerator<AgentEvent> {
  try {
    let proc = params.first;
    let translator = new DshJsonlTranslator();
    let canRetry = Boolean(params.firstSessionId);

    for (;;) {
      const attempt = yield* consumeAttempt(proc, translator, canRetry, params.getStopReason);
      if (attempt.staleSession && canRetry && params.getStopReason() === undefined) {
        canRetry = false;
        log.info('agent', 'dsh-session-stale', { retry: 'fresh-session' });
        proc = params.spawnAttempt(undefined);
        translator = new DshJsonlTranslator();
        continue;
      }
      break;
    }
  } finally {
    params.cleanup();
  }
}

async function* consumeAttempt(
  proc: DshProcess,
  translator: DshJsonlTranslator,
  canRetry: boolean,
  getStopReason: () => DshFinishReason | undefined,
): AsyncGenerator<AgentEvent, { staleSession: boolean }> {
  const child = proc.child;
  if (!child.pid) {
    const err = proc.runtimeError;
    yield {
      type: 'error',
      message: err ? `failed to spawn dsh: ${err.message}` : 'spawn returned no pid',
      terminationReason: 'failed',
    };
    return { staleSession: false };
  }

  let staleSession = false;
  let sawSession = false;
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let sawStdout = false;
  let silentExitTimer: ReturnType<typeof setTimeout> | undefined;
  const closeSilentStdout = (): void => {
    silentExitTimer = setTimeout(() => {
      if (!sawStdout && !child.stdout.readableEnded) child.stdout.destroy();
    }, 50);
  };
  child.once('exit', closeSilentStdout);
  try {
    for await (const line of rl) {
      sawStdout = true;
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (canRetry && !sawSession && isUnknownSessionError(parsed)) {
        staleSession = true;
        break;
      }
      const events = translator.translate(parsed);
      if (events.some((event) => event.type === 'system')) sawSession = true;
      yield* events;
    }
  } finally {
    if (silentExitTimer) clearTimeout(silentExitTimer);
    child.removeListener('exit', closeSilentStdout);
    rl.close();
  }

  if (staleSession) {
    await waitForExitCode(child);
    return { staleSession: true };
  }

  const earlyRuntimeError = proc.runtimeError;
  if (earlyRuntimeError && child.exitCode === null && child.signalCode === null) {
    yield* translator.fail(`dsh runtime error: ${earlyRuntimeError.message}`);
    return { staleSession: false };
  }

  const exitCode = await waitForExitCode(child);
  const stopReason = getStopReason();
  if (stopReason) {
    yield* translator.finish(stopReason);
    return { staleSession: false };
  }

  const runtimeError = proc.runtimeError;
  if (exitCode !== 0 && exitCode !== null) {
    if (!translator.terminalEmitted()) {
      const stderr = Buffer.concat(proc.stderrChunks).toString('utf8').trim();
      const detail = stderr ? `: ${stderr.slice(0, 500)}` : '';
      yield* translator.fail(`dsh exited with code ${exitCode}${detail}`);
    }
    return { staleSession: false };
  }
  if (runtimeError && !translator.terminalEmitted()) {
    yield* translator.fail(`dsh runtime error: ${runtimeError.message}`);
    return { staleSession: false };
  }
  if (!translator.terminalEmitted()) {
    yield* translator.finish();
  }
  return { staleSession: false };
}

async function waitForExitCode(child: DshChild): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return child.exitCode;
  }
  return new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code));
  });
}

/**
 * Probe `dsh headless --help` for the flags this adapter depends on. The
 * base `--version` check only proves the binary runs; DSH is prerelease and an
 * older or custom build can lack the headless JSON surface or its flags.
 */
async function probeHeadlessSurface(binary: string): Promise<AgentAvailability> {
  return new Promise<AgentAvailability>((resolve) => {
    const args = ['headless', '--help'] as const;
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: AgentAvailability): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    const fail = (extra: Partial<AgentPreflightDiagnostic>): void => {
      const diagnostic: AgentPreflightDiagnostic = {
        code: 'agent-headless-unsupported',
        agentId: 'dsh',
        agentName: DISPLAY_NAME,
        command: binary,
        binaryPath: binary,
        args,
        stdoutExcerpt: excerpt(stdout),
        stderrExcerpt: excerpt(stderr),
        ...extra,
      };
      finish({ ok: false, error: new AgentPreflightError(diagnostic), diagnostic });
    };

    let child;
    try {
      child = spawnProcess(binary, [...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      fail({ errno: (err as NodeJS.ErrnoException).code });
      return;
    }
    timer = setTimeout(() => {
      child.kill('SIGTERM');
      fail({ timeoutMs: HEADLESS_PROBE_TIMEOUT_MS });
    }, HEADLESS_PROBE_TIMEOUT_MS);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (err: NodeJS.ErrnoException) => fail({ errno: err.code }));
    child.once('exit', (exitCode, signal) => {
      if (settled) return;
      if (signal) {
        fail({ exitCode, signal });
        return;
      }
      if (exitCode !== 0) {
        fail({ exitCode });
        return;
      }
      const output = `${stdout}\n${stderr}`;
      const missing = REQUIRED_HEADLESS_FLAGS.filter((flag) => !output.includes(flag));
      if (missing.length > 0) {
        fail({
          expected: REQUIRED_HEADLESS_FLAGS.join(' '),
          actual: missing.join(' '),
        });
        return;
      }
      finish({ ok: true });
    });
  });
}

function writeCredentialPatch(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'lark-dsh-'));
  const path = join(dir, 'patch.yml');
  writeFileSync(path, STORED_CREDENTIALS_PATCH, 'utf8');
  let cleaned = false;
  return {
    path,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort: the OS will reclaim the temp dir eventually
      }
    },
  };
}

/**
 * The headless runner reports an unknown adopted session before mounting the
 * run, as a bare `error` event and exit 1. The adapter cannot clear the
 * bridge's session catalog itself, but it can start one fresh session and the
 * new `session` event replaces the stale id in the catalog.
 */
function isUnknownSessionError(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const event = raw as { type?: unknown; message?: unknown };
  if (event.type !== 'error' || typeof event.message !== 'string') return false;
  return (
    /session\b[^\n]*\bdoes not exist/i.test(event.message) ||
    /omit --session-id/i.test(event.message)
  );
}

function excerpt(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 500) : undefined;
}

function isWindowsCommandNotFoundLine(line: string): boolean {
  return (
    process.platform === 'win32' &&
    /is not recognized as an internal or external command|operable program or batch file/i.test(line)
  );
}
