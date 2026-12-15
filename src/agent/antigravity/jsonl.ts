import { log } from '../../core/logger';
import type { AgentEvent } from '../types';

export type AntigravityFinishReason = 'failed' | 'interrupted' | 'timeout';

export interface AntigravityProtocolDriftState {
  unknownEvents: number;
  anomalies: number;
}

const MAX_TEXT = 4096;
/** Terminal tool-step states that mean the tool did not complete successfully. */
const FAILED_TOOL_STATE = /ERROR|FAIL|CANCEL|INTERRUPT|ABORT/i;

/**
 * Translates Antigravity (`agy --input-format stream-json --output-format stream-json`)
 * NDJSON events into bridge {@link AgentEvent} items.
 */
export class AntigravityJsonlTranslator {
  private threadId: string | undefined;
  private terminal = false;
  private lastError: string | undefined;
  private streamedText = '';
  private lastTextStep: number | undefined;
  private readonly startedSteps = new Set<string>();
  private drift: AntigravityProtocolDriftState = { unknownEvents: 0, anomalies: 0 };

  translate(raw: unknown): AgentEvent[] {
    if (this.terminal) return [];
    if (!isRecord(raw) || typeof raw.event !== 'string') {
      this.drift.anomalies++;
      return [];
    }

    switch (raw.event) {
      case 'init':
        return this.translateInit(raw);
      case 'step_update':
        return this.translateStepUpdate(raw);
      case 'result':
        return this.translateResult(raw);
      default:
        this.drift.unknownEvents++;
        log.warn('jsonl', 'unknown_event', { agent: 'antigravity', eventType: raw.event });
        return [];
    }
  }

  /** Tail handling when the process exits before emitting a terminal `result`. */
  finish(reason: AntigravityFinishReason = 'failed'): AgentEvent[] {
    if (this.terminal) return [];
    if (reason === 'failed') {
      const detail = this.lastError ? `: ${this.lastError}` : '';
      return this.fail(`antigravity stream ended before a terminal event${detail}`);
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
    if (this.terminal) return [];
    this.terminal = true;
    return [{ type: 'error', message: truncate(message, MAX_TEXT), terminationReason: 'failed' }];
  }

  protocolDrift(): AntigravityProtocolDriftState {
    return { ...this.drift };
  }

  terminalEmitted(): boolean {
    return this.terminal;
  }

  private translateInit(raw: Record<string, unknown>): AgentEvent[] {
    const conversationId = stringValue(raw.conversation_id);
    if (!conversationId) {
      this.drift.anomalies++;
      return [];
    }
    this.threadId = conversationId;
    const init = recordValue(raw.init);
    const cwd = stringValue(init?.cwd);
    return [{ type: 'system', threadId: conversationId, ...(cwd ? { cwd } : {}) }];
  }

  private translateStepUpdate(raw: Record<string, unknown>): AgentEvent[] {
    const update = recordValue(raw.step_update);
    if (!update) {
      this.drift.anomalies++;
      return [];
    }
    const conversationId = stringValue(update.conversation_id) ?? stringValue(raw.conversation_id);
    if (conversationId && !this.threadId) {
      this.threadId = conversationId;
    }

    const stepType = stringValue(update.step_type);
    switch (stepType) {
      case 'agent_response':
        return this.translateAgentResponseStep(update);
      case 'tool':
        return this.translateToolStep(update);
      case 'error_message': {
        const message =
          errorString(update.error) ??
          stringValue(update.message) ??
          stringValue(update.text_delta);
        if (message) this.lastError = message;
        return [];
      }
      case 'user_input':
      case 'system_message':
        return [];
      default:
        return [];
    }
  }

  private translateAgentResponseStep(update: Record<string, unknown>): AgentEvent[] {
    const events: AgentEvent[] = [];
    const thinkingDelta = rawString(update.thinking_delta);
    if (thinkingDelta) {
      events.push({ type: 'thinking', delta: thinkingDelta });
    }
    const textDelta = rawString(update.text_delta);
    if (textDelta) {
      // Fallback final text spans every response step; keep separate steps from
      // running together (e.g. text before and after a tool call).
      const stepIndex = numberValue(update.step_index);
      if (this.streamedText && stepIndex !== undefined && stepIndex !== this.lastTextStep) {
        this.streamedText += '\n\n';
      }
      if (stepIndex !== undefined) this.lastTextStep = stepIndex;
      this.streamedText += textDelta;
      events.push({ type: 'text', delta: textDelta });
    }
    return events;
  }

  private translateToolStep(update: Record<string, unknown>): AgentEvent[] {
    const stepIndex = numberValue(update.step_index);
    const id = stepIndex !== undefined ? `step-${stepIndex}` : undefined;
    if (!id) {
      this.drift.anomalies++;
      return [];
    }

    const state = stringValue(update.state);
    const toolInfo = recordValue(update.tool_info);
    const name = stringValue(toolInfo?.name) ?? stringValue(update.tool_name) ?? 'tool';
    const input = toolInfo?.parameters ?? update.parameters ?? {};

    if (state === 'ACTIVE') {
      if (this.startedSteps.has(id)) return [];
      this.startedSteps.add(id);
      return [{ type: 'tool_use', id, name, input }];
    }

    const failedState = state !== undefined && FAILED_TOOL_STATE.test(state);
    if (state === 'DONE' || failedState) {
      const events: AgentEvent[] = [];
      if (!this.startedSteps.has(id)) {
        events.push({ type: 'tool_use', id, name, input });
      }
      this.startedSteps.delete(id);

      const errorText = errorString(toolInfo?.error) ?? errorString(update.error);
      const output =
        rawString(toolInfo?.output) ??
        rawString(update.output) ??
        errorText ??
        (failedState ? `tool ${state!.toLowerCase()}` : '');
      const isError =
        failedState ||
        toolInfo?.is_error === true ||
        update.is_error === true ||
        Boolean(errorText);

      events.push({
        type: 'tool_result',
        id,
        output,
        isError,
      });
      return events;
    }

    return [];
  }

  private translateResult(raw: Record<string, unknown>): AgentEvent[] {
    const res = recordValue(raw.result);
    if (!res) {
      this.drift.anomalies++;
      return [];
    }

    const conversationId = stringValue(res.conversation_id) ?? stringValue(raw.conversation_id);
    if (conversationId) {
      this.threadId = conversationId;
    }

    const status = stringValue(res.status);
    const finishedReason = stringValue(res.finished_reason);
    if (status === 'ERROR' || finishedReason === 'error') {
      const errorMsg =
        errorString(res.error) ??
        this.lastError ??
        'antigravity run failed';
      return this.fail(errorMsg);
    }
    // Any other non-success status (e.g. CANCELLED) must not look like a clean reply.
    if (status !== undefined && status !== 'SUCCESS') {
      return this.fail(
        errorString(res.error) ?? this.lastError ?? `antigravity run ended with status ${status}`,
      );
    }
    const finalContent =
      rawString(res.response) || (this.streamedText ? this.streamedText : undefined);
    // A reported error followed by an empty "success" would otherwise reach the
    // user as a blank reply.
    if (!finalContent && this.lastError) {
      return this.fail(this.lastError);
    }
    // Headless agy auto-denies tools that need approval (e.g. shell commands under
    // `--mode accept-edits`) and can then end "successfully" with no reply.
    const denied = deniedActionNames(res.denied_actions);
    if (!finalContent && denied.length > 0) {
      return this.fail(
        `antigravity denied actions that need approval in the current access mode: ${denied.join(', ')}`,
      );
    }

    this.terminal = true;
    const events: AgentEvent[] = [];

    const usage = recordValue(res.usage);
    if (usage) {
      events.push({
        type: 'usage',
        inputTokens: numberValue(usage.input_tokens),
        outputTokens: numberValue(usage.output_tokens),
        cachedInputTokens: numberValue(usage.cache_read_tokens),
        reasoningOutputTokens: numberValue(usage.thinking_tokens),
      });
    }

    if (finalContent) {
      events.push({ type: 'final_text', content: finalContent });
    }

    events.push({
      type: 'done',
      ...(this.threadId ? { threadId: this.threadId } : {}),
      terminationReason: 'normal',
    });
    return events;
  }
}

/** agy reports errors either as a string or as `{ type, message }`. */
function errorString(value: unknown): string | undefined {
  if (typeof value === 'string') return value || undefined;
  const rec = recordValue(value);
  return stringValue(rec?.message) ?? stringValue(rec?.type);
}

function deniedActionNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names = value
    .map((item) => (isRecord(item) ? stringValue(item.display_name) ?? stringValue(item.action) : undefined))
    .filter((name): name is string => Boolean(name));
  return [...new Set(names)];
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

function rawString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}
