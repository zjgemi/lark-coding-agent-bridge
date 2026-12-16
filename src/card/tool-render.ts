import type { ToolEntry } from './run-state';

const HEADER_SUMMARY_MAX = 80;
const BODY_FIELD_MAX = 600;
const OUTPUT_MAX = 1200;
/**
 * Cumulative cap on a tool's full body markdown (input + output + code fences
 * + headers). Even with per-field caps, pathological tools (many input
 * fields + maxed-out output) can stack to multi-KB bodies which, multiplied
 * across panels, push the card past Feishu's per-element size limit. This
 * is the last belt across the whole rendered body string.
 */
const BODY_TOTAL_MAX = 2500;

export function toolHeaderText(tool: ToolEntry): string {
  const icon = tool.status === 'done' ? '✅' : tool.status === 'error' ? '❌' : '⏳';
  const summary = summarizeInput(tool.name, tool.input);
  return summary ? `${icon} **${tool.name}** — ${summary}` : `${icon} **${tool.name}**`;
}

export function toolBodyMd(tool: ToolEntry): string {
  const parts: string[] = [];
  const inputMd = renderInput(tool);
  if (inputMd) parts.push(inputMd);

  if (tool.output) {
    const truncated = truncate(tool.output, OUTPUT_MAX);
    if (tool.status === 'error') {
      parts.push(`**Error**\n\`\`\`\n${truncated}\n\`\`\``);
    } else if (tool.name === 'Bash') {
      parts.push(renderBashOutput(truncated));
    } else {
      parts.push(`**Output**\n\`\`\`\n${truncated}\n\`\`\``);
    }
  } else if (tool.status === 'running') {
    parts.push('_运行中…_');
  }

  const body = parts.join('\n\n');
  if (body.length <= BODY_TOTAL_MAX) return body;
  return `${body.slice(0, BODY_TOTAL_MAX)}…\n\n_（body 已截断,完整内容查 \`/doctor\` 或日志）_`;
}

function summarizeInput(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const rec = input as Record<string, unknown>;
  const pick = (key: string, max = HEADER_SUMMARY_MAX): string => {
    const v = rec[key];
    if (typeof v !== 'string') return '';
    const oneLine = v.replace(/\s+/g, ' ').trim();
    return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
  };
  switch (name) {
    case 'Bash':
    case 'bash':
    case 'pwsh':
      return pick('command');
    case 'run_command':
      return pick('CommandLine') || pick('command');
    case 'Read':
    case 'Edit':
    case 'Write':
    case 'read':
    case 'edit':
    case 'write':
    case 'read_image':
    case 'NotebookEdit':
      return shortenPath(pick('file_path'));
    case 'view_file':
    case 'write_to_file':
    case 'replace_file_content':
    case 'multi_replace_file_content':
    case 'list_dir':
      return shortenPath(
        pick('Path') || pick('TargetFile') || pick('DirectoryPath') || pick('AbsolutePath') || pick('file_path') || pick('path'),
      );
    case 'Grep': {
      const pat = pick('pattern', 40);
      const path = pick('path', 30);
      return path ? `${pat} in ${shortenPath(path)}` : pat;
    }
    case 'grep': {
      const pat = pick('pattern', 40);
      const path = pick('path', 30);
      return path ? `${pat} in ${shortenPath(path)}` : pat;
    }
    case 'grep_search': {
      const pat = pick('Query', 40) || pick('pattern', 40);
      const path = pick('SearchPath', 30) || pick('path', 30);
      return path ? `${pat} in ${shortenPath(path)}` : pat;
    }
    case 'Glob':
    case 'glob':
      return pick('pattern');
    case 'apply_patch': {
      const patch = typeof rec.input === 'string' ? rec.input : '';
      const match = patch.match(/\*\*\* (?:Add|Update|Delete) File: (\S+)/);
      return match ? shortenPath(match[1]!) : 'patch';
    }
    case 'find_by_name':
      return pick('Pattern') || pick('pattern') || shortenPath(pick('SearchDirectory'));
    case 'WebFetch':
      return pick('url');
    case 'read_url_content':
      return pick('Url') || pick('url');
    case 'WebSearch':
      return pick('query', 60);
    case 'Agent':
    case 'Task':
      return pick('description') || pick('subagent_type');
    default:
      return (
        pick('command') ||
        pick('CommandLine') ||
        pick('file_path') ||
        pick('Path') ||
        pick('TargetFile') ||
        pick('path') ||
        pick('query') ||
        pick('Query')
      );
  }
}

function renderInput(tool: ToolEntry): string {
  const input = tool.input;
  if (!input || typeof input !== 'object') return '';
  const rec = input as Record<string, unknown>;
  const str = (k: string): string => (typeof rec[k] === 'string' ? rec[k] as string : '');

  switch (tool.name) {
    case 'Bash':
    case 'bash':
    case 'pwsh': {
      const cmd = str('command');
      return cmd ? `**Command**\n\`\`\`bash\n${truncate(cmd, BODY_FIELD_MAX)}\n\`\`\`` : '';
    }
    case 'run_command': {
      const cmd = str('CommandLine') || str('command');
      return cmd ? `**Command**\n\`\`\`bash\n${truncate(cmd, BODY_FIELD_MAX)}\n\`\`\`` : '';
    }
    case 'Read':
    case 'Edit':
    case 'Write':
    case 'read':
    case 'edit':
    case 'write':
    case 'read_image':
    case 'NotebookEdit': {
      const fp = str('file_path');
      return fp ? `**File** \`${fp}\`` : '';
    }
    case 'str_replace_editor': {
      const fp = str('path') || str('file_path');
      return fp ? `**File** \`${fp}\`` : '';
    }
    case 'apply_patch': {
      const patch = str('input');
      return patch
        ? `**Patch**\n\`\`\`diff\n${truncate(patch, BODY_FIELD_MAX)}\n\`\`\``
        : '';
    }
    case 'view_file':
    case 'write_to_file':
    case 'replace_file_content':
    case 'multi_replace_file_content': {
      const fp = str('Path') || str('TargetFile') || str('DirectoryPath') || str('AbsolutePath') || str('file_path');
      return fp ? `**File** \`${fp}\`` : '';
    }
    case 'list_dir': {
      const dir = str('DirectoryPath') || str('Path') || str('AbsolutePath') || str('path');
      return dir ? `**Directory** \`${dir}\`` : '';
    }
    case 'Grep': {
      const lines: string[] = [];
      if (str('pattern')) lines.push(`**Pattern** \`${str('pattern')}\``);
      if (str('path')) lines.push(`**Path** \`${str('path')}\``);
      return lines.join('\n');
    }
    case 'grep':
    case 'glob': {
      const lines: string[] = [];
      if (str('pattern')) lines.push(`**Pattern** \`${str('pattern')}\``);
      if (str('path')) lines.push(`**Path** \`${str('path')}\``);
      return lines.join('\n');
    }
    case 'grep_search': {
      const lines: string[] = [];
      const pat = str('Query') || str('pattern');
      const path = str('SearchPath') || str('path');
      if (pat) lines.push(`**Pattern** \`${pat}\``);
      if (path) lines.push(`**Path** \`${path}\``);
      return lines.join('\n');
    }
    case 'WebFetch':
      return str('url') ? `**URL** ${str('url')}` : '';
    case 'read_url_content': {
      const url = str('Url') || str('url');
      return url ? `**URL** ${url}` : '';
    }
    case 'WebSearch':
      return str('query') ? `**Query** \`${truncate(str('query'), BODY_FIELD_MAX)}\`` : '';
    default:
      return '';
  }
}

function renderBashOutput(out: string): string {
  // Some agents wrap stdout/stderr in xml-like tags; keep simple and just dump.
  return `**Output**\n\`\`\`\n${out}\n\`\`\``;
}

function shortenPath(p: string): string {
  return p;
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
