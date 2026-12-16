import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MODEL,
  isDefaultModel,
  modelLabel,
  normalizeModelSelection,
  resolveModelArg,
  supportedModels,
} from '../../../src/agent/models.js';

describe('agent model catalog', () => {
  it('offers a distinct catalog per agent kind, each led by the default sentinel', () => {
    const claude = supportedModels('claude');
    const codex = supportedModels('codex');
    expect(claude[0]?.value).toBe(DEFAULT_MODEL);
    expect(codex[0]?.value).toBe(DEFAULT_MODEL);
    expect(claude.map((m) => m.value)).toContain('claude-opus-4-8');
    expect(codex.map((m) => m.value)).toContain('gpt-5-codex');
    expect(claude.map((m) => m.value)).not.toContain('gpt-5-codex');
  });

  it('treats unset and the default sentinel as "use agent default"', () => {
    expect(isDefaultModel(undefined)).toBe(true);
    expect(isDefaultModel('')).toBe(true);
    expect(isDefaultModel(DEFAULT_MODEL)).toBe(true);
    expect(isDefaultModel('claude-opus-4-8')).toBe(false);
  });

  it('coerces unknown / cross-agent selections back to the default option', () => {
    expect(normalizeModelSelection('claude', 'claude-opus-4-8')).toBe('claude-opus-4-8');
    // A Codex model left over after switching a profile to Claude is invalid.
    expect(normalizeModelSelection('claude', 'gpt-5-codex')).toBe(DEFAULT_MODEL);
    expect(normalizeModelSelection('claude', undefined)).toBe(DEFAULT_MODEL);
  });

  it('resolves the --model argument, omitting it for the default', () => {
    expect(resolveModelArg('claude', 'claude-sonnet-5')).toBe('claude-sonnet-5');
    expect(resolveModelArg('claude', DEFAULT_MODEL)).toBeUndefined();
    expect(resolveModelArg('claude', undefined)).toBeUndefined();
    // Cross-agent value → no flag rather than a broken model.
    expect(resolveModelArg('codex', 'claude-opus-4-8')).toBeUndefined();
  });

  it('labels a stored value using the picker option text', () => {
    expect(modelLabel('claude', 'claude-opus-4-8')).toBe('Opus 4.8（最新）');
    expect(modelLabel('claude', DEFAULT_MODEL)).toContain('跟随默认');
  });
});

describe('Pi model catalog', () => {
  it('offers only the default sentinel, since Pi resolves ids from its own provider catalog', () => {
    expect(supportedModels('pi')).toEqual([{ value: DEFAULT_MODEL, label: expect.any(String) }]);
  });

  it('does not forward a model flag and coerces cross-agent leftovers', () => {
    expect(resolveModelArg('pi', undefined)).toBeUndefined();
    expect(resolveModelArg('pi', 'claude-opus-4-8')).toBeUndefined();
    expect(normalizeModelSelection('pi', 'gpt-5-codex')).toBe(DEFAULT_MODEL);
    expect(modelLabel('pi', undefined)).toContain('跟随默认');
  });
});

describe('Antigravity model catalog', () => {
  it('leads with the default sentinel and includes Antigravity models', () => {
    const models = supportedModels('antigravity');
    expect(models[0]?.value).toBe(DEFAULT_MODEL);
    expect(models.map((m) => m.value)).toContain('gemini-4-hydrogen-high');
  });

  it('resolves Antigravity models and coerces cross-agent leftovers', () => {
    expect(resolveModelArg('antigravity', undefined)).toBeUndefined();
    expect(resolveModelArg('antigravity', 'gemini-4-hydrogen-high')).toBe('gemini-4-hydrogen-high');
    expect(resolveModelArg('antigravity', 'claude-opus-4-8')).toBeUndefined();
    expect(normalizeModelSelection('antigravity', 'gpt-5-codex')).toBe(DEFAULT_MODEL);
    expect(modelLabel('antigravity', 'gemini-4-hydrogen-high')).toBe('Gemini 4 Hydrogen (High)');
  });
});

describe('DSH model catalog', () => {
  it('offers only the default sentinel, since DSH resolves its model from its own profile', () => {
    expect(supportedModels('dsh')).toEqual([{ value: DEFAULT_MODEL, label: expect.any(String) }]);
  });

  it('coerces cross-agent leftovers and never forwards one as a model flag', () => {
    expect(resolveModelArg('dsh', undefined)).toBeUndefined();
    expect(resolveModelArg('dsh', 'deepseek-flash')).toBeUndefined();
    expect(normalizeModelSelection('dsh', 'claude-opus-4-8')).toBe(DEFAULT_MODEL);
    expect(modelLabel('dsh', undefined)).toContain('跟随默认');
  });
});
