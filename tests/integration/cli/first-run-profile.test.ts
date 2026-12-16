import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { detectInstalledAgents, resolveExecutablePath } from '../../../src/cli/agent-detection';
import { createBootstrapProfileConfig } from '../../../src/cli/profile-bootstrap';
import { writeVersionExecutable } from '../../helpers/fake-executable';

const roots: string[] = [];

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'bridge-first-run-profile-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('first-run profile bootstrap', () => {
  it('creates a Codex profile with a default workspace and inherited user Codex home', async () => {
    const root = await makeRoot();
    const workspace = join(root, 'workspace');
    const profileDir = join(root, 'profiles', 'codex-dev');
    await mkdir(workspace, { recursive: true });
    const codex = await writeVersionExecutable(root, 'codex', 'codex 1.2.3');

    const profile = await createBootstrapProfileConfig({
      agentKind: 'codex',
      accounts: { app: { id: 'cli_codex', secret: '${APP_SECRET}', tenant: 'feishu' } },
      workspace,
      codexBinaryPath: codex,
      profileDir,
    });

    const workspaceRealpath = await realpath(workspace);
    expect(profile.agentKind).toBe('codex');
    expect(profile.workspaces).toEqual({ default: workspaceRealpath });
    expect(profile.codex).toMatchObject({
      binaryPath: codex,
      inheritCodexHome: true,
    });
    expect(profile.codex?.realpath).toBeUndefined();
    expect(profile.codex?.version).toBeUndefined();
    expect(profile.codex?.sha256).toBeUndefined();
    expect(profile.sandbox).toMatchObject({
      defaultMode: 'danger-full-access',
      maxMode: 'danger-full-access',
    });
    await expect(stat(join(profileDir, 'codex-home'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('creates a profile without requiring a user workspace', async () => {
    const root = await makeRoot();
    const defaultWorkspace = join(root, 'managed-workspaces', 'codex-dev', 'default');
    const profileDir = join(root, 'profiles', 'codex-dev');
    const codex = await writeVersionExecutable(root, 'codex', 'codex 1.2.3');

    const profile = await createBootstrapProfileConfig({
      agentKind: 'codex',
      accounts: { app: { id: 'cli_codex', secret: '${APP_SECRET}', tenant: 'feishu' } },
      codexBinaryPath: codex,
      profileDir,
      defaultWorkspace,
    });

    const defaultWorkspaceRealpath = await realpath(defaultWorkspace);
    expect(profile.workspaces.default).toBe(defaultWorkspaceRealpath);
  });

  it('reports missing Codex bootstrap binaries as agent preflight diagnostics', async () => {
    const root = await makeRoot();
    const missing = join(root, 'missing-codex');

    await expect(
      createBootstrapProfileConfig({
        agentKind: 'codex',
        accounts: { app: { id: 'cli_codex', secret: '${APP_SECRET}', tenant: 'feishu' } },
        codexBinaryPath: missing,
      }),
    ).rejects.toMatchObject({
      diagnostic: {
        code: 'agent-binary-not-found',
        agentId: 'codex',
        agentName: 'Codex CLI',
        command: missing,
        binaryPath: missing,
      },
    });
  });

  it('fails closed when a requested bootstrap workspace is not a directory', async () => {
    const root = await makeRoot();
    const file = join(root, 'not-a-dir');
    await writeFile(file, 'x', 'utf8');

    await expect(
      createBootstrapProfileConfig({
        agentKind: 'claude',
        accounts: { app: { id: 'cli_claude', secret: '${APP_SECRET}', tenant: 'feishu' } },
        workspace: file,
      }),
    ).rejects.toThrow(/路径不是目录/);
  });

  it('accepts a requested bootstrap workspace without requiring git', async () => {
    const root = await makeRoot();
    const workspace = join(root, 'workspace');
    await mkdir(workspace, { recursive: true });

    const profile = await createBootstrapProfileConfig({
      agentKind: 'claude',
      accounts: { app: { id: 'cli_claude', secret: '${APP_SECRET}', tenant: 'feishu' } },
      workspace,
    });

    await expect(realpath(workspace)).resolves.toBe(profile.workspaces.default);
  });

  it('leaves workspaces empty when neither explicit nor managed workspace is provided', async () => {
    await expect(
      createBootstrapProfileConfig({
        agentKind: 'claude',
        accounts: { app: { id: 'cli_claude', secret: '${APP_SECRET}', tenant: 'feishu' } },
      }),
    ).resolves.toMatchObject({
      workspaces: {},
    });
  });

  it('detects available agents from PATH without inventing missing tools', async () => {
    const root = await makeRoot();
    const codex = await writeVersionExecutable(root, 'codex', 'codex 1.2.3');
    const oldPath = process.env.PATH;
    const oldClaude = process.env.LARK_CHANNEL_CLAUDE_BIN;
    const oldCodex = process.env.LARK_CHANNEL_CODEX_BIN;
    const oldPi = process.env.LARK_CHANNEL_PI_BIN;
    const oldAgy = process.env.LARK_CHANNEL_ANTIGRAVITY_BIN;
    process.env.PATH = root;
    process.env.LARK_CHANNEL_CLAUDE_BIN = 'missing-claude';
    process.env.LARK_CHANNEL_CODEX_BIN = process.platform === 'win32' ? codex : 'codex';
    process.env.LARK_CHANNEL_PI_BIN = 'missing-pi';
    process.env.LARK_CHANNEL_ANTIGRAVITY_BIN = 'missing-agy';
    try {
      await expect(detectInstalledAgents()).resolves.toEqual([
        { kind: 'codex', binaryPath: codex },
      ]);
    } finally {
      process.env.PATH = oldPath;
      if (oldClaude === undefined) {
        delete process.env.LARK_CHANNEL_CLAUDE_BIN;
      } else {
        process.env.LARK_CHANNEL_CLAUDE_BIN = oldClaude;
      }
      if (oldCodex === undefined) {
        delete process.env.LARK_CHANNEL_CODEX_BIN;
      } else {
        process.env.LARK_CHANNEL_CODEX_BIN = oldCodex;
      }
      if (oldPi === undefined) {
        delete process.env.LARK_CHANNEL_PI_BIN;
      } else {
        process.env.LARK_CHANNEL_PI_BIN = oldPi;
      }
      if (oldAgy === undefined) {
        delete process.env.LARK_CHANNEL_ANTIGRAVITY_BIN;
      } else {
        process.env.LARK_CHANNEL_ANTIGRAVITY_BIN = oldAgy;
      }
    }
  });

  it('bootstraps a Pi profile by resolving the pi binary', async () => {
    const root = await makeRoot();
    const pi = await writeVersionExecutable(root, 'pi', '1.6.0');
    const oldPi = process.env.LARK_CHANNEL_PI_BIN;
    process.env.LARK_CHANNEL_PI_BIN = process.platform === 'win32' ? pi : 'pi';
    const oldPath = process.env.PATH;
    process.env.PATH = root;
    try {
      const profile = await createBootstrapProfileConfig({
        agentKind: 'pi',
        accounts: { app: { id: 'cli_pi', secret: '${APP_SECRET}', tenant: 'feishu' } },
      });

      expect(profile.agentKind).toBe('pi');
      expect(profile.pi?.binaryPath).toBe(pi);
      // No Codex block is invented for a Pi profile.
      expect(profile.codex).toBeUndefined();
    } finally {
      process.env.PATH = oldPath;
      if (oldPi === undefined) {
        delete process.env.LARK_CHANNEL_PI_BIN;
      } else {
        process.env.LARK_CHANNEL_PI_BIN = oldPi;
      }
    }
  });

  it('detects an installed pi binary alongside the other agents', async () => {
    const root = await makeRoot();
    const pi = await writeVersionExecutable(root, 'pi', '1.6.0');
    const oldPath = process.env.PATH;
    const olds = {
      claude: process.env.LARK_CHANNEL_CLAUDE_BIN,
      codex: process.env.LARK_CHANNEL_CODEX_BIN,
      pi: process.env.LARK_CHANNEL_PI_BIN,
      antigravity: process.env.LARK_CHANNEL_ANTIGRAVITY_BIN,
    };
    process.env.PATH = root;
    process.env.LARK_CHANNEL_CLAUDE_BIN = 'missing-claude';
    process.env.LARK_CHANNEL_CODEX_BIN = 'missing-codex';
    process.env.LARK_CHANNEL_PI_BIN = process.platform === 'win32' ? pi : 'pi';
    process.env.LARK_CHANNEL_ANTIGRAVITY_BIN = 'missing-agy';
    try {
      await expect(detectInstalledAgents()).resolves.toEqual([{ kind: 'pi', binaryPath: pi }]);
    } finally {
      process.env.PATH = oldPath;
      for (const [key, value] of Object.entries(olds)) {
        const envKey =
          key === 'claude'
            ? 'LARK_CHANNEL_CLAUDE_BIN'
            : key === 'codex'
              ? 'LARK_CHANNEL_CODEX_BIN'
              : key === 'pi'
                ? 'LARK_CHANNEL_PI_BIN'
                : 'LARK_CHANNEL_ANTIGRAVITY_BIN';
        if (value === undefined) delete process.env[envKey];
        else process.env[envKey] = value;
      }
    }
  });

  it('bootstraps an Antigravity profile by resolving the agy binary', async () => {
    const root = await makeRoot();
    const agy = await writeVersionExecutable(root, 'agy', '1.5.30');
    const oldAgy = process.env.LARK_CHANNEL_ANTIGRAVITY_BIN;
    process.env.LARK_CHANNEL_ANTIGRAVITY_BIN = process.platform === 'win32' ? agy : 'agy';
    const oldPath = process.env.PATH;
    process.env.PATH = root;
    try {
      const profile = await createBootstrapProfileConfig({
        agentKind: 'antigravity',
        accounts: { app: { id: 'cli_agy', secret: '${APP_SECRET}', tenant: 'feishu' } },
      });

      expect(profile.agentKind).toBe('antigravity');
      expect(profile.antigravity?.binaryPath).toBe(agy);
      expect(profile.codex).toBeUndefined();
      expect(profile.pi).toBeUndefined();
    } finally {
      process.env.PATH = oldPath;
      if (oldAgy === undefined) {
        delete process.env.LARK_CHANNEL_ANTIGRAVITY_BIN;
      } else {
        process.env.LARK_CHANNEL_ANTIGRAVITY_BIN = oldAgy;
      }
    }
  });

  it('detects an installed agy binary alongside the other agents', async () => {
    const root = await makeRoot();
    const agy = await writeVersionExecutable(root, 'agy', '1.5.30');
    const oldPath = process.env.PATH;
    const olds = {
      claude: process.env.LARK_CHANNEL_CLAUDE_BIN,
      codex: process.env.LARK_CHANNEL_CODEX_BIN,
      pi: process.env.LARK_CHANNEL_PI_BIN,
      antigravity: process.env.LARK_CHANNEL_ANTIGRAVITY_BIN,
    };
    process.env.PATH = root;
    process.env.LARK_CHANNEL_CLAUDE_BIN = 'missing-claude';
    process.env.LARK_CHANNEL_CODEX_BIN = 'missing-codex';
    process.env.LARK_CHANNEL_PI_BIN = 'missing-pi';
    process.env.LARK_CHANNEL_ANTIGRAVITY_BIN = process.platform === 'win32' ? agy : 'agy';
    try {
      await expect(detectInstalledAgents()).resolves.toEqual([
        { kind: 'antigravity', binaryPath: agy },
      ]);
    } finally {
      process.env.PATH = oldPath;
      for (const [key, value] of Object.entries(olds)) {
        const envKey =
          key === 'claude'
            ? 'LARK_CHANNEL_CLAUDE_BIN'
            : key === 'codex'
              ? 'LARK_CHANNEL_CODEX_BIN'
              : key === 'pi'
                ? 'LARK_CHANNEL_PI_BIN'
                : 'LARK_CHANNEL_ANTIGRAVITY_BIN';
        if (value === undefined) delete process.env[envKey];
        else process.env[envKey] = value;
      }
    }
  });

  it('bootstraps a DSH profile by resolving the dsh binary', async () => {
    const root = await makeRoot();
    const dsh = await writeVersionExecutable(root, 'dsh', '0.3.0-rc.2');
    const oldDsh = process.env.LARK_CHANNEL_DSH_BIN;
    process.env.LARK_CHANNEL_DSH_BIN = process.platform === 'win32' ? dsh : 'dsh';
    const oldPath = process.env.PATH;
    process.env.PATH = root;
    try {
      const profile = await createBootstrapProfileConfig({
        agentKind: 'dsh',
        accounts: { app: { id: 'cli_dsh', secret: '${APP_SECRET}', tenant: 'feishu' } },
      });

      expect(profile.agentKind).toBe('dsh');
      expect(profile.dsh?.binaryPath).toBe(dsh);
      expect(profile.codex).toBeUndefined();
      expect(profile.pi).toBeUndefined();
      expect(profile.antigravity).toBeUndefined();
    } finally {
      process.env.PATH = oldPath;
      if (oldDsh === undefined) {
        delete process.env.LARK_CHANNEL_DSH_BIN;
      } else {
        process.env.LARK_CHANNEL_DSH_BIN = oldDsh;
      }
    }
  });

  it('detects an installed dsh binary alongside the other agents', async () => {
    const root = await makeRoot();
    const dsh = await writeVersionExecutable(root, 'dsh', '0.3.0-rc.2');
    const oldPath = process.env.PATH;
    const keys = {
      claude: 'LARK_CHANNEL_CLAUDE_BIN',
      codex: 'LARK_CHANNEL_CODEX_BIN',
      pi: 'LARK_CHANNEL_PI_BIN',
      antigravity: 'LARK_CHANNEL_ANTIGRAVITY_BIN',
      dsh: 'LARK_CHANNEL_DSH_BIN',
    } as const;
    const olds = {
      claude: process.env.LARK_CHANNEL_CLAUDE_BIN,
      codex: process.env.LARK_CHANNEL_CODEX_BIN,
      pi: process.env.LARK_CHANNEL_PI_BIN,
      antigravity: process.env.LARK_CHANNEL_ANTIGRAVITY_BIN,
      dsh: process.env.LARK_CHANNEL_DSH_BIN,
    };
    process.env.PATH = root;
    process.env.LARK_CHANNEL_CLAUDE_BIN = 'missing-claude';
    process.env.LARK_CHANNEL_CODEX_BIN = 'missing-codex';
    process.env.LARK_CHANNEL_PI_BIN = 'missing-pi';
    process.env.LARK_CHANNEL_ANTIGRAVITY_BIN = 'missing-agy';
    process.env.LARK_CHANNEL_DSH_BIN = process.platform === 'win32' ? dsh : 'dsh';
    try {
      await expect(detectInstalledAgents()).resolves.toEqual([{ kind: 'dsh', binaryPath: dsh }]);
    } finally {
      process.env.PATH = oldPath;
      for (const name of Object.keys(keys) as Array<keyof typeof keys>) {
        const value = olds[name];
        if (value === undefined) delete process.env[keys[name]];
        else process.env[keys[name]] = value;
      }
    }
  });

  it('resolves Windows-style PATHEXT command shims from PATH', async () => {
    const root = await makeRoot();
    await writeExecutable(root, 'codex.cmd', '@echo off\r\necho codex 1.2.3\r\n');
    const oldPath = process.env.PATH;
    const oldPathExt = process.env.PATHEXT;
    process.env.PATH = root;
    process.env.PATHEXT = '.cmd;.exe';
    try {
      await expect(resolveExecutablePath('codex')).resolves.toBe(join(root, 'codex.cmd'));
    } finally {
      process.env.PATH = oldPath;
      if (oldPathExt === undefined) {
        delete process.env.PATHEXT;
      } else {
        process.env.PATHEXT = oldPathExt;
      }
    }
  });
});

async function writeExecutable(root: string, name: string, content: string): Promise<string> {
  const file = join(root, name);
  await writeFile(file, content, { mode: 0o755 });
  return file;
}
