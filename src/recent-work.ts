import { stripQuietMarker } from './message-text.js';

export interface RecentWorkRow {
  id: string;
  kind: string;
  source: string;
  seq: number;
  created_at: number;
  content: string | null;
}

export const RECENT_WORK_ROWS = 256;
export const MAX_RECENT_WORK_ROW_BYTES = 128 * 1024;
const MAX_RECORD_CHARS = 4000;

type Payload = Record<string, unknown>;
type Entry = {
  row: RecentWorkRow;
  kind: string;
  content: unknown;
  echo?: string;
  tool?: { provider: string; id: string; phase: string };
  // Proven by an exact copy written by the adapter, or explicit in a stream notification.
  native?: string;
};

function object(value: unknown): Payload {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Payload) : {};
}

function parse(content: string): unknown {
  try {
    return JSON.parse(content);
  } catch {
    return content;
  }
}

function pick(value: Payload, ...keys: string[]): Payload {
  return Object.fromEntries(keys.filter((key) => key in value).map((key) => [key, value[key]]));
}

function toolContent(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.flatMap((part) => {
    const block = object(part);
    switch (block.type) {
      case 'text':
        return [block.text];
      case 'content':
        return [toolContent([block.content])].flat();
      case 'resource':
        return [pick(object(block.resource), 'uri', 'text')];
      case 'image':
      case 'audio':
        return [pick(block, 'type', 'mimeType')];
      case 'resource_link':
      case 'web_search_result':
        return [pick(block, 'type', 'uri', 'url', 'title', 'name')];
      case 'diff':
        return [pick(block, 'type', 'path', 'oldText', 'newText')];
      default:
        return [];
    }
  });
}

function entry(row: RecentWorkRow, kind: string, content: unknown): Entry {
  return { row, kind, content };
}

function assistantText(row: RecentWorkRow, kind: string, value: unknown): Entry[] {
  if (typeof value !== 'string') return [];
  const text = stripQuietMarker(value);
  return text.trim() ? [{ ...entry(row, kind, text), echo: value }] : [];
}

function tool(
  row: RecentWorkRow,
  provider: string,
  id: unknown,
  phase: string,
  content: Payload,
  original: Payload,
): Entry {
  const record = entry(row, phase, { ...content, toolId: id });
  if (typeof id === 'string' && id) {
    record.tool = { provider, id, phase };
    // Matching IDs alone is unsafe: Codex can reuse an item ID in another thread.
    record.echo = JSON.stringify(original);
  }
  return record;
}

function activity(row: RecentWorkRow, value: Payload): Entry | undefined {
  if (value.type === 'tool_use' || value.type === 'server_tool_use')
    return tool(
      row,
      'claude',
      value.id,
      'tool_call',
      {
        tool: value.name,
        input: value.input,
      },
      value,
    );
  if (typeof value.type === 'string' && value.type.endsWith('tool_result'))
    return tool(
      row,
      'claude',
      value.tool_use_id,
      'tool_result',
      {
        status:
          value.is_error === true ? 'failed' : value.is_error === false ? 'completed' : undefined,
        output: toolContent(value.content),
      },
      value,
    );

  if (value.sessionUpdate === 'tool_call' || value.sessionUpdate === 'tool_call_update') {
    return tool(
      row,
      'gemini',
      value.toolCallId,
      value.sessionUpdate === 'tool_call' ? 'tool_call' : 'tool_result',
      {
        ...pick(value, 'title', 'kind', 'status', 'locations'),
        input: value.rawInput,
        output: value.rawOutput ?? toolContent(value.content),
      },
      value,
    );
  }

  const type =
    typeof value.type === 'string'
      ? value.type.replace(/_([a-z])/g, (_, c) => c.toUpperCase())
      : '';
  const fields = pick(value, 'status', 'cwd', 'durationMs');
  let detail: Payload;
  switch (type) {
    case 'commandExecution':
      detail = {
        command: value.command,
        output: value.aggregatedOutput ?? value.aggregated_output,
        exitCode: value.exitCode ?? value.exit_code,
      };
      break;
    case 'mcpToolCall': {
      const result = object(value.result);
      detail = {
        ...pick(value, 'server', 'tool', 'arguments', 'error'),
        output: toolContent(result.content),
        structuredOutput: result.structuredContent ?? result.structured_content,
      };
      break;
    }
    case 'fileChange':
      detail = pick(value, 'changes');
      break;
    case 'webSearch':
      detail = pick(value, 'query', 'action');
      break;
    default:
      return undefined;
  }
  const phase =
    value.status === 'in_progress' || value.status === 'inProgress' ? 'tool_call' : 'tool_result';
  return tool(row, 'codex', value.id, phase, { type, ...fields, ...detail }, value);
}

function progress(row: RecentWorkRow, value: Payload): Entry {
  const record = entry(row, 'tool_output', pick(value, 'method', 'itemId', 'offset', 'delta'));
  if (typeof value.itemId === 'string') {
    record.tool = { provider: 'codex', id: value.itemId, phase: 'tool_output' };
    const native = row.kind === 'provider_partial' ? row.source : value.threadId;
    if (typeof native === 'string' && native) record.native = native;
  }
  return record;
}

function status(row: RecentWorkRow, value: Payload): Entry | undefined {
  if (value.type === 'system') {
    const lifecycle = [
      'task_started',
      'task_updated',
      'task_progress',
      'task_notification',
      'background_tasks_changed',
      'compact_boundary',
    ].includes(String(value.subtype));
    if (lifecycle || (value.subtype === 'status' && value.status === 'compacting'))
      return {
        ...entry(
          row,
          'provider_status',
          pick(
            value,
            'subtype',
            'status',
            'task_id',
            'tool_use_id',
            'description',
            'summary',
            'last_tool_name',
            'output_file',
            'resource_links',
            'tasks',
            'patch',
            'compact_metadata',
          ),
        ),
        echo: row.content ?? undefined,
      };
  }
  if (
    value.type === 'result' &&
    (value.is_error === true || String(value.subtype).startsWith('error'))
  )
    return entry(row, 'provider_status', pick(value, 'subtype', 'stop_reason', 'errors', 'result'));
  return undefined;
}

function records(row: RecentWorkRow): Entry[] {
  if (['usage', 'native_transcript', 'native_metadata'].includes(row.kind)) return [];
  if (row.content === null)
    return [entry(row, row.kind, 'Large record. Read the full record with history using this id.')];

  const value = object(parse(row.content));
  if (row.kind === 'provider_message' || row.kind === 'legacy_provider_message') {
    if (value.type === 'assistant' || value.type === 'user') {
      const blocks = object(value.message).content;
      const projected = (Array.isArray(blocks) ? blocks : []).flatMap((block) => {
        const data = object(block);
        if (value.type === 'assistant' && data.type === 'text')
          return assistantText(row, 'provider_text', data.text);
        return activity(row, data) ?? [];
      });
      const result = object(value.tool_use_result);
      const evidence = pick(
        result,
        'interrupted',
        'isImage',
        'filePath',
        'exitCode',
        'status',
        'taskId',
        'agentId',
        'outputFile',
        'backgroundTaskId',
        'backgroundTaskStatus',
      );
      if (
        typeof value.tool_use_result === 'string' &&
        !projected.some((record) =>
          JSON.stringify(record.content).includes(JSON.stringify(value.tool_use_result)),
        )
      ) {
        evidence.output = value.tool_use_result;
      }
      for (const field of ['stdout', 'stderr']) {
        const text = result[field];
        if (
          typeof text === 'string' &&
          text.trim() &&
          !projected.some((record) =>
            JSON.stringify(record.content).includes(JSON.stringify(text).slice(1, -1)),
          )
        )
          evidence[field] = text;
      }
      if (Object.keys(evidence).length)
        projected.push(
          entry(row, 'tool_evidence', {
            toolId: projected.find((record) => record.tool)?.tool?.id,
            ...evidence,
          }),
        );
      return projected;
    }
    const record = status(row, value);
    return record ? [record] : [];
  }
  if (row.kind === 'provider_item') {
    if (value.type === 'agentMessage' || value.type === 'agent_message')
      return assistantText(row, 'provider_text', value.text);
    const record = activity(row, value);
    if (record) return [record];
    if (['error', 'todoList', 'todo_list', 'plan'].includes(String(value.type)))
      return [entry(row, 'provider_status', pick(value, 'type', 'message', 'items', 'text'))];
    return [];
  }
  if (row.kind === 'provider_partial') {
    if (value.method === 'item/agentMessage/delta')
      return assistantText(row, 'provider_text', value.delta);
    return typeof value.delta === 'string' &&
      value.delta.trim() &&
      /^item\/(commandExecution|fileChange|mcpToolCall)\//.test(String(value.method))
      ? [progress(row, value)]
      : [];
  }
  if (row.kind === 'partial' || row.kind === 'assistant')
    return assistantText(row, row.kind, row.content);
  if (row.kind === 'activity' || row.kind === 'tool_result') {
    if (value.type === 'tool_progress')
      return value.heartbeat === true
        ? []
        : [
            entry(
              row,
              'provider_status',
              pick(
                value,
                'type',
                'tool_use_id',
                'tool_name',
                'elapsed_time_seconds',
                'task_id',
                'subagent_retry',
              ),
            ),
          ];
    const record = activity(row, value) ?? status(row, value);
    if (record) return [record];
    if (
      /^item\/(commandExecution|fileChange|mcpToolCall)\//.test(String(value.method)) &&
      typeof value.delta === 'string'
    )
      return [progress(row, value)];
    if (
      ['system', 'reasoning', 'thinking', 'redacted_thinking', 'usage'].includes(
        String(value.type),
      ) ||
      ['agent_thought_chunk', 'usage_update'].includes(String(value.sessionUpdate))
    )
      return [];
  }
  return [entry(row, row.kind, row.content)];
}

function paired(raw: Entry, next: Entry | undefined): next is Entry {
  if (!next || raw.echo === undefined || raw.echo !== next.echo) return false;
  if (!raw.tool)
    return raw.kind === 'provider_status'
      ? next.kind === 'provider_status' && next.row.kind === 'activity'
      : next.row.kind === 'partial';
  return (
    (next.row.kind === 'activity' || next.row.kind === 'tool_result') &&
    raw.tool.provider === next.tool?.provider &&
    raw.tool.id === next.tool.id &&
    raw.tool.phase === next.tool.phase
  );
}

function select(rows: RecentWorkRow[]): Entry[] {
  const candidates = rows.map(records);
  const copies = new Set<Entry>();
  for (const [i, group] of candidates.entries()) {
    const row = rows[i]!;
    if (row.kind !== 'provider_message' && row.kind !== 'provider_item') continue;
    // Claude emits complete blocks in order immediately after archiving the message.
    // Codex archives a completion before emitting activity. Gemini archives it after activity.
    // Outside this sequence the normalized event has only a run ID, so leave ambiguous
    // records alone instead of merging the same item ID from two provider sessions.
    let j = i + 1;
    for (const record of group) {
      if (!record.echo) continue;
      const preceding = record.tool?.provider === 'gemini';
      const normalized = candidates[preceding ? i - 1 : j]?.[0];
      // Do not match across a coverage/refusal gap or another archived record.
      const neighbor = rows[preceding ? i : j];
      const before = rows[preceding ? i - 1 : j - 1];
      if (
        neighbor?.seq === (before?.seq ?? -2) + 1 &&
        paired(record, normalized) &&
        normalized.row.source &&
        !normalized.native
      ) {
        copies.add(record);
        normalized.native = row.source || undefined;
        if (!preceding) j++;
      }
    }
  }

  const candidatesWithoutCopies = candidates.flat().filter((record) => !copies.has(record));
  const completed = new Map<string, string>();
  const finishedCalls = new Map<string, Payload>();
  const key = (scope: string, id: string) => JSON.stringify([scope, id]);
  return candidatesWithoutCopies
    .reverse()
    .filter((record) => {
      const { tool, row, native } = record;
      if (row.kind === 'handoff' || row.kind === 'interrupted') finishedCalls.clear();
      if (tool?.provider !== 'codex') return true;
      const content = object(record.content);
      if (tool.phase === 'tool_result') {
        const scope = native || (row.kind === 'provider_item' ? row.source : '');
        if (scope && typeof content.output === 'string')
          completed.set(key(scope, tool.id), content.output);
        if (row.kind === 'activity' && native) finishedCalls.set(key(row.source, tool.id), content);
      }
      if (tool.phase === 'tool_call' && row.kind === 'activity' && row.source) {
        const result = finishedCalls.get(key(row.source, tool.id));
        if (
          result &&
          ['command', 'cwd', 'server', 'tool', 'arguments', 'changes', 'query'].every(
            (field) =>
              content[field] === undefined ||
              JSON.stringify(content[field]) === JSON.stringify(result[field]),
          )
        ) {
          finishedCalls.delete(key(row.source, tool.id));
          return false;
        }
      }
      if (tool.phase === 'tool_output' && native && typeof content.delta === 'string') {
        const output = completed.get(key(native, tool.id));
        if (output?.includes(content.delta)) return false;
      }
      return true;
    })
    .reverse();
}

function render(record: Entry, limit: number, stamp: (at: number) => string): string {
  const { row, kind, content } = record;
  const header = { id: row.id, kind, seq: row.seq, at: stamp(row.created_at) };
  const full = JSON.stringify({ ...header, content });
  if (full.length <= limit) return full;
  const text = typeof content === 'string' ? content : JSON.stringify(content);
  const marker = '[excerpt; read the full record with history using this id]';
  const excerpt = (size: number) => {
    const head = Math.ceil(size / 2);
    const tail = size - head;
    return JSON.stringify({
      ...header,
      content: [text.slice(0, head), marker, tail ? text.slice(-tail) : '']
        .filter(Boolean)
        .join('\n'),
    });
  };
  if (excerpt(0).length > limit) return '';
  let low = 0;
  let high = Math.min(limit, text.length);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (excerpt(mid).length <= limit) low = mid;
    else high = mid - 1;
  }
  return excerpt(low);
}

/** Select a recent suffix of complete JSON records. The archive remains the source of full output. */
export function recentWork(
  rows: RecentWorkRow[],
  budget: number,
  stamp: (at: number) => string,
): string {
  const lines: string[] = [];
  let remaining = budget;
  // Give other recent records room even when the entire work budget is small.
  const recordLimit = Math.min(MAX_RECORD_CHARS, Math.max(200, Math.floor(budget / 2)));
  for (const record of select(rows).reverse()) {
    const line = render(record, Math.min(budget, recordLimit), stamp);
    if (!line) continue;
    if (line.length > remaining) break;
    lines.push(line);
    remaining -= line.length + 1;
  }
  return lines.reverse().join('\n');
}
