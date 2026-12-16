import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { AgentPreflightError } from '../agent/preflight';
import { createDefaultProfileConfig, type AgentKind, type ProfileConfig } from '../config/profile-schema';
import type { AppConfig } from '../config/schema';
import { resolveWorkingDirectory } from '../policy/workspace';
import { resolveExecutablePath } from './agent-detection';

export interface BootstrapProfileInput {
  agentKind: AgentKind;
  accounts: AppConfig['accounts'];
  preferences?: AppConfig['preferences'];
  secrets?: AppConfig['secrets'];
  workspace?: string;
  defaultWorkspace?: string;
  codexBinaryPath?: string;
  piBinaryPath?: string;
  antigravityBinaryPath?: string;
  dshBinaryPath?: string;
  profileDir?: string;
}

export async function createBootstrapProfileConfig(
  input: BootstrapProfileInput,
): Promise<ProfileConfig> {
  const workspace = input.workspace
    ? await resolveBootstrapWorkspace(input.workspace)
    : input.defaultWorkspace
      ? await ensureManagedDefaultWorkspace(input.defaultWorkspace)
      : undefined;
  const codex =
    input.agentKind === 'codex'
      ? await createBootstrapCodexConfig(input.codexBinaryPath)
      : undefined;
  const pi =
    input.agentKind === 'pi' ? await createBootstrapPiConfig(input.piBinaryPath) : undefined;
  const antigravity =
    input.agentKind === 'antigravity'
      ? await createBootstrapAntigravityConfig(input.antigravityBinaryPath)
      : undefined;
  const dsh =
    input.agentKind === 'dsh'
      ? await createBootstrapDshConfig(input.dshBinaryPath)
      : undefined;
  const profile = createDefaultProfileConfig({
    agentKind: input.agentKind,
    accounts: input.accounts,
    preferences: input.preferences,
    secrets: input.secrets,
    ...(codex ? { codex } : {}),
    ...(pi ? { pi } : {}),
    ...(antigravity ? { antigravity } : {}),
    ...(dsh ? { dsh } : {}),
  });
  if (workspace) {
    profile.workspaces = {
      ...profile.workspaces,
      default: workspace,
    };
  }
  if (input.profileDir && profile.codex?.inheritCodexHome === false) {
    await mkdir(join(input.profileDir, 'codex-home'), { recursive: true });
  }
  return profile;
}

export async function resolveBootstrapWorkspace(workspace: string): Promise<string> {
  const resolved = await resolveWorkingDirectory(workspace);
  if (!resolved.ok) throw new Error(resolved.userVisible);
  return resolved.cwdRealpath;
}

async function ensureManagedDefaultWorkspace(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  return realpath(path);
}

export async function createBootstrapCodexConfig(binaryPath: string | undefined) {
  const command = binaryPath ?? process.env.LARK_CHANNEL_CODEX_BIN ?? 'codex';
  return { binaryPath: await resolveBootstrapBinary('codex', 'Codex CLI', command) };
}

export async function createBootstrapPiConfig(binaryPath: string | undefined) {
  const command = binaryPath ?? process.env.LARK_CHANNEL_PI_BIN ?? 'pi';
  return { binaryPath: await resolveBootstrapBinary('pi', 'Pi', command) };
}

export async function createBootstrapAntigravityConfig(binaryPath: string | undefined) {
  const command = binaryPath ?? process.env.LARK_CHANNEL_ANTIGRAVITY_BIN ?? 'agy';
  return { binaryPath: await resolveBootstrapBinary('antigravity', 'Antigravity', command) };
}

export async function createBootstrapDshConfig(binaryPath: string | undefined) {
  const command = binaryPath ?? process.env.LARK_CHANNEL_DSH_BIN ?? 'dsh';
  return { binaryPath: await resolveBootstrapBinary('dsh', 'DeepSeek Harness', command) };
}

/**
 * Resolve the agent binary for a freshly bootstrapped profile, raising a
 * preflight diagnostic (rather than a bare ENOENT) when it can't be found.
 */
async function resolveBootstrapBinary(
  agentId: 'codex' | 'pi' | 'antigravity' | 'dsh',
  agentName: string,
  command: string,
): Promise<string> {
  try {
    return await resolveExecutablePath(command);
  } catch (err) {
    const errno = (err as NodeJS.ErrnoException).code;
    throw new AgentPreflightError({
      code: bootstrapBinaryErrorCode(errno),
      agentId,
      agentName,
      command,
      binaryPath: command,
      errno,
    });
  }
}

function bootstrapBinaryErrorCode(errno: string | undefined) {
  if (errno === 'EACCES' || errno === 'EPERM') return 'agent-binary-not-executable';
  if (errno === 'ELOOP' || errno === 'ENOTDIR' || errno === 'EINVAL') {
    return 'agent-binary-resolve-failed';
  }
  return 'agent-binary-not-found';
}
