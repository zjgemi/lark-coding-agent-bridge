import { describe, expect, it } from 'vitest';
import { AntigravityJsonlTranslator } from '../../../src/agent/antigravity/jsonl.js';
import type { AgentEvent } from '../../../src/agent/types.js';

function translateAll(lines: unknown[]): {
  events: AgentEvent[];
  translator: AntigravityJsonlTranslator;
} {
  const translator = new AntigravityJsonlTranslator();
  const events = lines.flatMap((line) => translator.translate(line));
  return { events, translator };
}

describe('AntigravityJsonlTranslator', () => {
  it('translates init, streamed text deltas, usage, final_text, and result into AgentEvents', () => {
    const { events, translator } = translateAll([
      {
        event: 'init',
        conversation_id: 'conv-1',
        init: { cwd: '/repo', tools: ['run_command'], permission_mode: 'always-proceed' },
      },
      {
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-1',
          step_index: 0,
          state: 'DONE',
          step_type: 'user_input',
        },
      },
      {
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-1',
          step_index: 1,
          state: 'ACTIVE',
          step_type: 'agent_response',
          text_delta: 'Hello ',
        },
      },
      {
        event: 'step_update',
        step_update: {
          conversation_id: 'conv-1',
          step_index: 1,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: 'world',
        },
      },
      {
        event: 'result',
        result: {
          conversation_id: 'conv-1',
          status: 'SUCCESS',
          response: 'Hello world',
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            thinking_tokens: 5,
            cache_read_tokens: 10,
          },
        },
      },
    ]);

    expect(events).toEqual([
      { type: 'system', threadId: 'conv-1', cwd: '/repo' },
      { type: 'text', delta: 'Hello ' },
      { type: 'text', delta: 'world' },
      {
        type: 'usage',
        inputTokens: 100,
        outputTokens: 20,
        cachedInputTokens: 10,
        reasoningOutputTokens: 5,
      },
      { type: 'final_text', content: 'Hello world' },
      { type: 'done', threadId: 'conv-1', terminationReason: 'normal' },
    ]);
    expect(translator.terminalEmitted()).toBe(true);
    expect(translator.protocolDrift()).toEqual({ unknownEvents: 0, anomalies: 0 });
  });

  it('translates active and completed tool steps and deduplicates repeated active events', () => {
    const { events } = translateAll([
      { event: 'init', conversation_id: 'conv-tools' },
      {
        event: 'step_update',
        step_update: {
          step_index: 2,
          state: 'ACTIVE',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: { name: 'run_command', parameters: { CommandLine: 'ls -la' } },
        },
      },
      {
        event: 'step_update',
        step_update: {
          step_index: 2,
          state: 'ACTIVE',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: { name: 'run_command', parameters: { CommandLine: 'ls -la' } },
        },
      },
      {
        event: 'step_update',
        step_update: {
          step_index: 2,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: {
            name: 'run_command',
            parameters: { CommandLine: 'ls -la' },
            output: 'total 4',
          },
        },
      },
      {
        event: 'step_update',
        step_update: {
          step_index: 3,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'view_file',
          tool_info: {
            name: 'view_file',
            parameters: { Path: '/missing.txt' },
            error: 'ENOENT',
            is_error: true,
          },
        },
      },
    ]);

    expect(events).toEqual([
      { type: 'system', threadId: 'conv-tools' },
      {
        type: 'tool_use',
        id: 'step-2',
        name: 'run_command',
        input: { CommandLine: 'ls -la' },
      },
      {
        type: 'tool_result',
        id: 'step-2',
        output: 'total 4',
        isError: false,
      },
      {
        type: 'tool_use',
        id: 'step-3',
        name: 'view_file',
        input: { Path: '/missing.txt' },
      },
      {
        type: 'tool_result',
        id: 'step-3',
        output: 'ENOENT',
        isError: true,
      },
    ]);
  });

  it('surfaces error result events and ignores subsequent trailing records', () => {
    const { events, translator } = translateAll([
      { event: 'init', conversation_id: 'conv-err' },
      {
        event: 'result',
        result: {
          conversation_id: 'conv-err',
          status: 'ERROR',
          error: 'bad input',
          finished_reason: 'error',
        },
      },
      {
        event: 'step_update',
        step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'ignored' },
      },
    ]);

    expect(events).toEqual([
      { type: 'system', threadId: 'conv-err' },
      { type: 'error', message: 'bad input', terminationReason: 'failed' },
    ]);
    expect(translator.terminalEmitted()).toBe(true);
  });

  it('handles premature stream end vs interruption via finish()', () => {
    const failed = new AntigravityJsonlTranslator();
    failed.translate({ event: 'init', conversation_id: 'conv-1' });
    failed.translate({
      event: 'step_update',
      step_update: { step_index: 1, state: 'DONE', step_type: 'error_message', error: 'crashed' },
    });
    expect(failed.finish()).toEqual([
      {
        type: 'error',
        message: 'antigravity stream ended before a terminal event: crashed',
        terminationReason: 'failed',
      },
    ]);

    const interrupted = new AntigravityJsonlTranslator();
    interrupted.translate({ event: 'init', conversation_id: 'conv-2' });
    interrupted.translate({
      event: 'step_update',
      step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'partial' },
    });
    expect(interrupted.finish('interrupted')).toEqual([
      { type: 'final_text', content: 'partial' },
      { type: 'done', threadId: 'conv-2', terminationReason: 'interrupted' },
    ]);
  });

  it('tracks protocol drift for malformed or unknown events', () => {
    const { events, translator } = translateAll([
      'not-an-object',
      { event: 'future_event' },
      { event: 'step_update', step_update: 'bad' },
    ]);

    expect(events).toEqual([]);
    expect(translator.protocolDrift()).toEqual({ unknownEvents: 1, anomalies: 2 });
  });
  it('emits an error tool_result for failed or cancelled tool steps', () => {
    const { events } = translateAll([
      {
        event: 'step_update',
        step_update: { step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_info: { name: 'run_command', parameters: {} } },
      },
      {
        event: 'step_update',
        step_update: { step_index: 3, state: 'ERROR', step_type: 'tool', tool_info: { name: 'run_command', error: 'permission denied' } },
      },
      {
        event: 'step_update',
        step_update: { step_index: 4, state: 'CANCELED', step_type: 'tool', tool_info: { name: 'view_file', parameters: {} } },
      },
    ]);

    expect(events).toEqual([
      { type: 'tool_use', id: 'step-3', name: 'run_command', input: {} },
      { type: 'tool_result', id: 'step-3', output: 'permission denied', isError: true },
      { type: 'tool_use', id: 'step-4', name: 'view_file', input: {} },
      { type: 'tool_result', id: 'step-4', output: 'tool canceled', isError: true },
    ]);
  });

  it('fails non-success result statuses with the last reported error', () => {
    const { events } = translateAll([
      {
        event: 'step_update',
        step_update: { step_index: 1, state: 'DONE', step_type: 'error_message', error: 'quota exceeded' },
      },
      { event: 'result', result: { status: 'CANCELLED', response: '' } },
    ]);
    expect(events).toEqual([{ type: 'error', message: 'quota exceeded', terminationReason: 'failed' }]);

    const unknown = translateAll([{ event: 'result', result: { status: 'CANCELLED' } }]);
    expect(unknown.events).toEqual([
      { type: 'error', message: 'antigravity run ended with status CANCELLED', terminationReason: 'failed' },
    ]);
  });

  it('fails an empty success result when an error was reported', () => {
    const { events } = translateAll([
      {
        event: 'step_update',
        step_update: { step_index: 1, state: 'DONE', step_type: 'error_message', error: 'quota exceeded' },
      },
      { event: 'result', result: { status: 'SUCCESS', response: '' } },
    ]);
    expect(events).toEqual([{ type: 'error', message: 'quota exceeded', terminationReason: 'failed' }]);
  });

  it('separates fallback text from different response steps', () => {
    const { events } = translateAll([
      { event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', text_delta: 'Let me ' } },
      { event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', text_delta: 'check.' } },
      { event: 'step_update', step_update: { step_index: 5, step_type: 'agent_response', text_delta: 'Done.' } },
      { event: 'result', result: { status: 'SUCCESS' } },
    ]);
    expect(events.filter((e) => e.type === 'final_text')).toEqual([
      { type: 'final_text', content: 'Let me check.\n\nDone.' },
    ]);
  });
  it('reads object-shaped tool errors and reports denied actions on an empty reply', () => {
    // Shapes captured from `agy --mode plan` in headless stream-json mode.
    const { events } = translateAll([
      {
        event: 'step_update',
        step_update: {
          step_index: 2,
          state: 'ERROR',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: {
            name: 'run_command',
            parameters: { CommandLine: 'touch x' },
            error: { type: 'TOOL_ERROR', message: 'permission check failed' },
          },
        },
      },
      {
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: '',
          denied_actions: [{ action: 'command', display_name: 'Bash' }],
        },
      },
    ]);

    expect(events).toEqual([
      { type: 'tool_use', id: 'step-2', name: 'run_command', input: { CommandLine: 'touch x' } },
      { type: 'tool_result', id: 'step-2', output: 'permission check failed', isError: true },
      {
        type: 'error',
        message: 'antigravity denied actions that need approval in the current access mode: Bash',
        terminationReason: 'failed',
      },
    ]);
  });

  it('keeps a normal reply when some actions were denied', () => {
    const { events } = translateAll([
      {
        event: 'result',
        result: { status: 'SUCCESS', response: 'I could not run it.', denied_actions: [{ action: 'command' }] },
      },
    ]);
    expect(events).toEqual([
      { type: 'final_text', content: 'I could not run it.' },
      { type: 'done', terminationReason: 'normal' },
    ]);
  });
});
