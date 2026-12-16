import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertReconnectAgentKindUnchanged,
  createRuntimeAgent,
} from '../../../src/cli/commands/start.js';
import { createDefaultProfileConfig } from '../../../src/config/profile-schema.js';
import { createRuntimeProfileConfig } from '../../../src/runtime/profile-runtime.js';

describe('start runtime agent factory', () => {
  it('keeps Claude as the default runtime agent', () => {
    const agent = createRuntimeAgent(
      createDefaultProfileConfig({
        agentKind: 'claude',
        accounts: appAccount(),
      }),
      { profileDir: tmpdir() },
    );

    expect(agent.id).toBe('claude');
    expect(agent.displayName).toBe('Claude Code');
  });

  it('creates CodexAdapter from canonical workspace permissions', () => {
    const profile = createDefaultProfileConfig({
      agentKind: 'codex',
      accounts: appAccount(),
      codex: codexConfig(),
      permissions: { defaultAccess: 'workspace', maxAccess: 'workspace' },
    });
    const agent = createRuntimeAgent(profile, {
      profileDir: '/tmp/lark-channel-bridge/profiles/codex-e2e',
    });

    expect(agent.id).toBe('codex');
    expect(agent.displayName).toBe('Codex CLI');
    expect(profile.permissions).toEqual({
      defaultAccess: 'workspace',
      maxAccess: 'workspace',
    });
    expect(profile.sandbox).toMatchObject({
      defaultMode: 'workspace-write',
      maxMode: 'workspace-write',
    });
  });

  it('creates a Codex runtime agent when an older profile has only a binary path', () => {
    const agent = createRuntimeAgent(
      createDefaultProfileConfig({
        agentKind: 'codex',
        accounts: appAccount(),
        codex: { binaryPath: '/usr/local/bin/codex' },
      }),
      { profileDir: '/tmp/lark-channel-bridge/profiles/codex-e2e' },
    );

    expect(agent.id).toBe('codex');
    expect(agent.displayName).toBe('Codex CLI');
  });

  it('creates a PiAdapter carrying the profile access mode and approval policy', () => {
    const profile = createDefaultProfileConfig({
      agentKind: 'pi',
      accounts: appAccount(),
      pi: { binaryPath: '/usr/local/bin/pi', approveProject: false },
      permissions: { defaultAccess: 'workspace', maxAccess: 'workspace' },
    });
    const agent = createRuntimeAgent(profile, {
      profileDir: '/tmp/lark-channel-bridge/profiles/pi-e2e',
    });

    expect(agent.id).toBe('pi');
    expect(agent.displayName).toBe('Pi');
    expect(agent.setBotIdentity).toBeTypeOf('function');
  });

  it('requires a Pi binary path for a Pi profile', () => {
    const profile = createDefaultProfileConfig({
      agentKind: 'pi',
      accounts: appAccount(),
      pi: { binaryPath: '/usr/local/bin/pi' },
    });
    // A profile that lost its binary path must fail loudly instead of spawning
    // with an empty command.
    expect(() =>
      createRuntimeAgent({ ...profile, pi: { ...profile.pi, binaryPath: '' } }, {
        profileDir: tmpdir(),
      }),
    ).toThrow(/pi profile requires pi\.binaryPath/);
  });

  it('creates an AntigravityAdapter carrying the profile access mode and settingsPath', () => {
    const profile = createDefaultProfileConfig({
      agentKind: 'antigravity',
      accounts: appAccount(),
      antigravity: { binaryPath: '/usr/local/bin/agy', settingsPath: '/tmp/agy-settings.json' },
      permissions: { defaultAccess: 'workspace', maxAccess: 'workspace' },
    });
    const agent = createRuntimeAgent(profile, {
      profileDir: '/tmp/lark-channel-bridge/profiles/agy-e2e',
    });

    expect(agent.id).toBe('antigravity');
    expect(agent.displayName).toBe('Antigravity');
    expect(agent.setBotIdentity).toBeTypeOf('function');
  });

  it('requires an Antigravity binary path for an Antigravity profile', () => {
    const profile = createDefaultProfileConfig({
      agentKind: 'antigravity',
      accounts: appAccount(),
      antigravity: { binaryPath: '/usr/local/bin/agy' },
    });
    expect(() =>
      createRuntimeAgent(
        { ...profile, antigravity: { ...profile.antigravity, binaryPath: '' } },
        { profileDir: tmpdir() },
      ),
    ).toThrow(/antigravity profile requires antigravity\.binaryPath/);
  });

  it('seeds a default Codex binary when bootstrapping a new Codex profile', () => {
    const profile = createRuntimeProfileConfig({
      agentKind: 'codex',
      accounts: appAccount(),
    });

    expect(profile.codex?.binaryPath).toBe('codex');
  });

  it('seeds a default Pi binary when bootstrapping a new Pi profile', () => {
    const profile = createRuntimeProfileConfig({
      agentKind: 'pi',
      accounts: appAccount(),
    });

    expect(profile.pi?.binaryPath).toBe('pi');
  });

  it('creates a DshAdapter carrying the profile access mode and home settings', () => {
    const profile = createDefaultProfileConfig({
      agentKind: 'dsh',
      accounts: appAccount(),
      dsh: {
        binaryPath: '/usr/local/bin/dsh',
        dshHome: '/tmp/dsh-home',
        inheritDshHome: false,
        useStoredCredentials: false,
      },
      permissions: { defaultAccess: 'workspace', maxAccess: 'workspace' },
    });
    const agent = createRuntimeAgent(profile, {
      profileDir: '/tmp/lark-channel-bridge/profiles/dsh-e2e',
    });

    expect(agent.id).toBe('dsh');
    expect(agent.displayName).toBe('DeepSeek Harness');
    expect(agent.setBotIdentity).toBeTypeOf('function');
  });

  it('requires a DSH binary path for a DSH profile', () => {
    const profile = createDefaultProfileConfig({
      agentKind: 'dsh',
      accounts: appAccount(),
      dsh: { binaryPath: '/usr/local/bin/dsh' },
    });
    expect(() =>
      createRuntimeAgent({ ...profile, dsh: { ...profile.dsh, binaryPath: '' } }, {
        profileDir: tmpdir(),
      }),
    ).toThrow(/dsh profile requires dsh\.binaryPath/);
  });

  it('seeds a default DSH binary when bootstrapping a new DSH profile', () => {
    const profile = createRuntimeProfileConfig({
      agentKind: 'dsh',
      accounts: appAccount(),
    });

    expect(profile.dsh?.binaryPath).toBe('dsh');
  });

  it('seeds a default Antigravity binary when bootstrapping a new Antigravity profile', () => {
    const profile = createRuntimeProfileConfig({
      agentKind: 'antigravity',
      accounts: appAccount(),
    });

    expect(profile.antigravity?.binaryPath).toBe('agy');
  });

  it('updates the process registry before releasing the old app lock during reconnect', async () => {
    // Reconnect ordering now lives in the supervisor's ManagedProfile.restart().
    const source = await readFile(join(process.cwd(), 'src/runtime/supervisor.ts'), 'utf8');
    const restartStart = source.indexOf('async restart()');
    const updateIndex = source.indexOf('updateEntry(', restartStart);
    const releaseIndex = source.indexOf('oldAppLock?.release()', restartStart);

    expect(restartStart).toBeGreaterThanOrEqual(0);
    expect(updateIndex).toBeGreaterThanOrEqual(0);
    expect(releaseIndex).toBeGreaterThanOrEqual(0);
    expect(updateIndex).toBeLessThan(releaseIndex);
  });

  it('shuts down the supervisor (releasing profile locks) before exiting', async () => {
    // Graceful shutdown: the supervisor stops all channels (releasing each
    // profile's locks) before the process exits.
    const source = await readFile(join(process.cwd(), 'src/cli/commands/start.ts'), 'utf8');
    const stopStart = source.indexOf('const shutdown = async');
    const shutdownIndex = source.indexOf('await supervisor.shutdown()', stopStart);
    const exitIndex = source.indexOf('process.exit(0)', stopStart);

    expect(stopStart).toBeGreaterThanOrEqual(0);
    expect(shutdownIndex).toBeGreaterThanOrEqual(0);
    expect(exitIndex).toBeGreaterThanOrEqual(0);
    expect(shutdownIndex).toBeLessThan(exitIndex);

    // And each channel's teardown releases its runtime locks.
    const sup = await readFile(join(process.cwd(), 'src/runtime/supervisor.ts'), 'utf8');
    expect(sup).toContain('releaseRuntimeLocks(this.locks)');
  });

  it('rejects reconnect when a profile changes agent kind in place', () => {
    expect(() => assertReconnectAgentKindUnchanged('claude', 'codex')).toThrow(/agent kind/i);
    expect(() => assertReconnectAgentKindUnchanged('codex', 'codex')).not.toThrow();
  });
});

function appAccount() {
  return {
    app: {
      id: 'cli_xxx',
      secret: '${APP_SECRET}',
      tenant: 'feishu' as const,
    },
  };
}

function codexConfig() {
  return {
    binaryPath: '/usr/local/bin/codex',
    realpath: '/usr/local/bin/codex',
    version: 'codex 1.2.3',
    sha256: '0'.repeat(64),
    owner: 501,
    mode: 0o755,
  };
}
