import { log } from '../../core/logger';
import type { AgentEvent } from '../types';

export type DshFinishReason = 'failed' | 'interrupted' | 'timeout';

export interface DshProtocolDriftState {
  unknownEvents: number;
  anomalies: number;
}

const MAX_TEXT = 4096;

/**
 * Translates the `dsh headless --json` NDJSON stream into bridge AgentEvents.
 *
 * Relevant shapes (DSH 0.3.0-rc.2, `@deepseek-ai/dsh-headless/src/json-stream.ts`):
 *  - `{type:'session', sessionId, cwd}`        → the opening session identity
 *  - `{type:'status', phase, ...}`             → step usage on `step_end`
 *  - `{type:'text', text}` / `{type:'thinking', text}` → committed message blocks
 *  - `{type:'tool_call', callId, tool, input}` / `{type:'tool_result', ...}`
 *  - `{type:'final', sessionId, reason, text}` → the only terminal event
 *  - `{type:'error', message}`                 → a runner failure outside a turn
 *
 * `text` and `thinking` arrive when the step commits, not per token. The
 * terminal `final.text` is the lossless final answer; every other string is
 * bounded by DSH (8 KiB, flagged `truncated`).
 */
export class DshJsonlTranslator {
  private threadId: string | undefined;
  private terminal = false;
  private streamedText = '';
  private readonly unknownTypes = new Set<string>();
  private drift: DshProtocolDriftState = { unknownEvents: 0, anomalies: 0 };

  translate(raw: unknown): AgentEvent[] {
    if (this.terminal) return [];
    if (!isRecord(raw) || typeof raw.type !== 'string') {
      this.drift.anomalies++;
      return [];
    }

    switch (raw.type) {
      case 'session':
        return this.translateSession(raw);
      case 'status':
        return this.translateStatus(raw);
      case 'text': {
        const text = stringValue(raw.text);
        if (!text) return [];
        this.streamedText += text;
        return [{ type: 'text', delta: text }];
      }
      case 'thinking': {
        const text = stringValue(raw.text);
        return text ? [{ type: 'thinking', delta: text }] : [];
      }
      case 'tool_call': {
        const id = stringValue(raw.callId);
        if (!id) {
          this.drift.anomalies++;
          return [];
        }
        return [
          {
            type: 'tool_use',
            id,
            name: stringValue(raw.tool) ?? 'tool',
            input: raw.input ?? {},
          },
        ];
      }
      case 'tool_result': {
        const id = stringValue(raw.callId);
        if (!id) {
          this.drift.anomalies++;
          return [];
        }
        const error = formatToolError(raw.error);
        const result = stringValue(raw.result) ?? '';
        const output = error ? (result ? `${result}\n${error}` : error) : result;
        return [
          {
            type: 'tool_result',
            id,
            output,
            isError: raw.status === 'error' || error !== undefined,
          },
        ];
      }
      case 'final':
        return this.translateFinal(raw);
      case 'error':
        return this.fail(stringValue(raw.message) ?? 'dsh run failed');
      default: {
        this.drift.unknownEvents++;
        if (!this.unknownTypes.has(raw.type)) {
          this.unknownTypes.add(raw.type);
          log.warn('jsonl', 'unknown_event', { agent: 'dsh', eventType: raw.type });
        }
        return [];
      }
    }
  }

  /** Tail handling when the process exits before emitting a terminal `final`. */
  finish(reason: DshFinishReason = 'failed'): AgentEvent[] {
    if (this.terminal) return [];
    if (reason === 'failed') {
      return this.fail('dsh stream ended before a terminal event');
    }
    this.terminal = true;
    const events: AgentEvent[] = [];
    if (this.streamedText) {
      events.push({ type: 'final_text', content: this.streamedText });
    }
    events.push({
      type: 'done',
      ...(this.threadId ? { threadId: this.threadId } : {}),
      terminationReason: reason,
    });
    return events;
  }

  fail(message: string): AgentEvent[] {
    return this.failWithText(message);
  }

  terminalEmitted(): boolean {
    return this.terminal;
  }

  protocolDrift(): DshProtocolDriftState {
    return { ...this.drift };
  }

  private translateSession(raw: Record<string, unknown>): AgentEvent[] {
    const id = stringValue(raw.sessionId);
    if (!id) {
      this.drift.anomalies++;
      return [];
    }
    this.threadId = id;
    const cwd = stringValue(raw.cwd);
    return [{ type: 'system', threadId: id, ...(cwd ? { cwd } : {}) }];
  }

  private translateStatus(raw: Record<string, unknown>): AgentEvent[] {
    if (raw.phase !== 'step_end') return [];
    const usage = recordValue(raw.usage);
    if (!usage) return [];
    return [
      {
        type: 'usage',
        inputTokens: numberValue(usage.inputTokens),
        outputTokens: numberValue(usage.outputTokens),
        cachedInputTokens: numberValue(usage.cacheReadTokens),
        reasoningOutputTokens: numberValue(usage.reasoningTokens),
      },
    ];
  }

  private translateFinal(raw: Record<string, unknown>): AgentEvent[] {
    const reason = recordValue(raw.reason);
    const text = stringValue(raw.text);
    if (!reason) {
      this.drift.anomalies++;
      return this.failWithText('dsh run ended without a terminal turn reason', text);
    }

    switch (stringValue(reason.kind)) {
      case 'completed': {
        this.terminal = true;
        const events: AgentEvent[] = [];
        if (text) events.push({ type: 'final_text', content: text });
        events.push({
          type: 'done',
          ...(this.threadId ? { threadId: this.threadId } : {}),
          terminationReason: 'normal',
        });
        return events;
      }
      case 'aborted':
      case 'interrupted': {
        this.terminal = true;
        const events: AgentEvent[] = [];
        const interruptedText = text || this.streamedText;
        if (interruptedText) {
          events.push({ type: 'final_text', content: interruptedText });
        }
        events.push({
          type: 'done',
          ...(this.threadId ? { threadId: this.threadId } : {}),
          terminationReason: 'interrupted',
        });
        return events;
      }
      case 'error':
        return this.failWithText(dshErrorText(reason.error) ?? 'dsh turn failed', text);
      case 'max-tokens':
        return this.failWithText('dsh turn ended at the output token limit', text);
      case 'blocked':
        return this.failWithText('dsh turn was blocked', text);
      default:
        return this.failWithText(
          `dsh turn ended with reason ${stringValue(reason.kind) ?? 'unknown'}`,
          text,
        );
    }
  }

  private failWithText(message: string, text?: string): AgentEvent[] {
    if (this.terminal) return [];
    this.terminal = true;
    const events: AgentEvent[] = [];
    if (text) {
      events.push({ type: 'final_text', content: text });
    }
    events.push({
      type: 'error',
      message: truncate(message, MAX_TEXT),
      terminationReason: 'failed',
    });
    return events;
  }
}

/** A `tool_result.error` carries `{name, code, reason?}`; flatten it for the card. */
function formatToolError(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const record = recordValue(value);
  if (!record) {
    if (typeof value === 'string') return value || undefined;
    const text = safeStringify(value);
    return text || undefined;
  }
  const code = stringValue(record.code);
  const reason = stringValue(record.reason) ?? stringValue(record.message);
  const name = stringValue(record.name);
  const detail = reason ?? name;
  if (code && detail) return `${code}: ${detail}`;
  if (code) return code;
  if (detail) return detail;
  const text = safeStringify(record);
  return text ? text : undefined;
}

/** Flatten the durable `LlmFailure` carried by a failed turn. */
function dshErrorText(value: unknown): string | undefined {
  if (typeof value === 'string') return value || undefined;
  const record = recordValue(value);
  if (!record) return undefined;
  const message = stringValue(record.message);
  const code = stringValue(record.code);
  if (message && code) return `${code}: ${message}`;
  return message ?? code ?? (safeStringify(record) || undefined);
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}
