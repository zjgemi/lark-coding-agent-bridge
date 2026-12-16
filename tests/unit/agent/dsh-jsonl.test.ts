import { describe, expect, it } from 'vitest';
import { DshJsonlTranslator } from '../../../src/agent/dsh/jsonl.js';
import type { AgentEvent } from '../../../src/agent/types.js';

describe('DshJsonlTranslator', () => {
  it('opens with the session identity and cwd', () => {
    const translator = new DshJsonlTranslator();
    expect(translator.translate({ type: 'session', sessionId: 'session-1', cwd: '/repo' })).toEqual([
      { type: 'system', threadId: 'session-1', cwd: '/repo' },
    ]);
  });

  it('translates committed text and thinking blocks into deltas', () => {
    const translator = new DshJsonlTranslator();
    translator.translate({ type: 'session', sessionId: 'session-1', cwd: '/repo' });

    expect(
      translator.translate({ type: 'text', text: 'first' }),
    ).toEqual([{ type: 'text', delta: 'first' }]);
    expect(translator.translate({ type: 'thinking', text: 'think' })).toEqual([
      { type: 'thinking', delta: 'think' },
    ]);
    expect(translator.translate({ type: 'text', text: 'second' })).toEqual([
      { type: 'text', delta: 'second' },
    ]);
  });

  it('maps tool calls and results, flattening structured tool errors', () => {
    const translator = new DshJsonlTranslator();
    translator.translate({ type: 'session', sessionId: 'session-1', cwd: '/repo' });

    expect(
      translator.translate({
        type: 'tool_call',
        callId: 'call-1',
        tool: 'bash',
        input: { command: 'ls' },
      }),
    ).toEqual([
      { type: 'tool_use', id: 'call-1', name: 'bash', input: { command: 'ls' } },
    ]);

    expect(
      translator.translate({
        type: 'tool_result',
        callId: 'call-1',
        status: 'error',
        result: '',
        error: { name: 'AutoReview', code: 'AUTO_REVIEW_DENIED', reason: 'not allowed' },
      }),
    ).toEqual([
      {
        type: 'tool_result',
        id: 'call-1',
        output: 'AUTO_REVIEW_DENIED: not allowed',
        isError: true,
      },
    ]);
  });

  it('reports accumulated step usage on step_end', () => {
    const translator = new DshJsonlTranslator();
    translator.translate({ type: 'session', sessionId: 'session-1', cwd: '/repo' });

    expect(translator.translate({ type: 'status', phase: 'step_start', turn: 1, step: 1 })).toEqual(
      [],
    );
    expect(
      translator.translate({
        type: 'status',
        phase: 'step_end',
        turn: 1,
        step: 1,
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          cacheReadTokens: 3,
          reasoningTokens: 2,
        },
      }),
    ).toEqual([
      {
        type: 'usage',
        inputTokens: 10,
        outputTokens: 5,
        cachedInputTokens: 3,
        reasoningOutputTokens: 2,
      },
    ]);
  });

  it('closes a completed run with final_text and done(normal)', () => {
    const translator = new DshJsonlTranslator();
    translator.translate({ type: 'session', sessionId: 'session-1', cwd: '/repo' });
    translator.translate({ type: 'text', text: 'hello' });

    expect(
      translator.translate({
        type: 'final',
        sessionId: 'session-1',
        reason: { kind: 'completed' },
        text: 'hello',
      }),
    ).toEqual([
      { type: 'final_text', content: 'hello' },
      { type: 'done', threadId: 'session-1', terminationReason: 'normal' },
    ]);
    expect(translator.terminalEmitted()).toBe(true);
    expect(translator.translate({ type: 'text', text: 'late' })).toEqual([]);
  });

  it('maps an aborted final to done(interrupted)', () => {
    const translator = new DshJsonlTranslator();
    translator.translate({ type: 'session', sessionId: 'session-1', cwd: '/repo' });

    expect(
      translator.translate({
        type: 'final',
        sessionId: 'session-1',
        reason: { kind: 'aborted' },
        text: 'partial',
      }),
    ).toEqual([
      { type: 'final_text', content: 'partial' },
      { type: 'done', threadId: 'session-1', terminationReason: 'interrupted' },
    ]);
  });

  it('maps a failed final to an error carrying code and message', () => {
    const translator = new DshJsonlTranslator();
    translator.translate({ type: 'session', sessionId: 'session-1', cwd: '/repo' });

    const events = translator.translate({
      type: 'final',
      sessionId: 'session-1',
      reason: {
        kind: 'error',
        error: { code: 'MISSING_CREDENTIAL', message: 'no API key' },
      },
      text: '',
    });
    expect(events).toEqual([
      {
        type: 'error',
        message: 'MISSING_CREDENTIAL: no API key',
        terminationReason: 'failed',
      },
    ]);
  });

  it('treats max-tokens and unknown turn reasons as failures', () => {
    const maxTokens = new DshJsonlTranslator();
    maxTokens.translate({ type: 'session', sessionId: 'session-1', cwd: '/repo' });
    expect(
      maxTokens.translate({
        type: 'final',
        sessionId: 'session-1',
        reason: { kind: 'max-tokens' },
        text: 'cut off',
      }),
    ).toEqual([
      { type: 'final_text', content: 'cut off' },
      {
        type: 'error',
        message: 'dsh turn ended at the output token limit',
        terminationReason: 'failed',
      },
    ]);

    const unknown = new DshJsonlTranslator();
    unknown.translate({ type: 'session', sessionId: 'session-2', cwd: '/repo' });
    const events = unknown.translate({
      type: 'final',
      sessionId: 'session-2',
      reason: { kind: 'custom-reason' },
      text: '',
    });
    expect(events[0]).toMatchObject({ type: 'error', terminationReason: 'failed' });
  });

  it('fails when a final event carries no terminal reason', () => {
    const translator = new DshJsonlTranslator();
    translator.translate({ type: 'session', sessionId: 'session-1', cwd: '/repo' });
    expect(
      translator.translate({ type: 'final', sessionId: 'session-1', reason: null, text: 'x' }),
    ).toEqual([
      { type: 'final_text', content: 'x' },
      {
        type: 'error',
        message: 'dsh run ended without a terminal turn reason',
        terminationReason: 'failed',
      },
    ]);
  });

  it('maps a runner-level error event', () => {
    const translator = new DshJsonlTranslator();
    expect(translator.translate({ type: 'error', message: 'bad args' })).toEqual([
      { type: 'error', message: 'bad args', terminationReason: 'failed' },
    ]);
  });

  it('ignores unknown events and records protocol drift', () => {
    const translator = new DshJsonlTranslator();
    translator.translate({ type: 'session', sessionId: 'session-1', cwd: '/repo' });
    expect(translator.translate({ type: 'mystery', value: 1 })).toEqual([]);
    expect(translator.translate({ type: 'mystery', value: 2 })).toEqual([]);
    expect(translator.protocolDrift()).toEqual({ unknownEvents: 2, anomalies: 0 });
  });

  it('finishes an interrupted stream with the text seen so far', () => {
    const translator = new DshJsonlTranslator();
    translator.translate({ type: 'session', sessionId: 'session-1', cwd: '/repo' });
    translator.translate({ type: 'text', text: 'partial' });
    expect(translator.finish('interrupted')).toEqual([
      { type: 'final_text', content: 'partial' },
      { type: 'done', threadId: 'session-1', terminationReason: 'interrupted' },
    ]);
  });

  it('finishes a failed stream with an error when no terminal arrived', () => {
    const translator = new DshJsonlTranslator();
    translator.translate({ type: 'session', sessionId: 'session-1', cwd: '/repo' });
    const events: AgentEvent[] = translator.finish();
    expect(events).toEqual([
      {
        type: 'error',
        message: 'dsh stream ended before a terminal event',
        terminationReason: 'failed',
      },
    ]);
  });
});
