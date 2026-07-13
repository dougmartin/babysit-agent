import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const MAX_MESSAGES = 500;
const MAX_TEXT_CHARS = 4000;

export interface ChatMessage {
  time: number;
  kind: 'user' | 'assistant' | 'thinking' | 'tool';
  text: string;
  tool?: string;
}

/** ~/.claude/projects/<sanitized-root> — Claude Code's transcript folder for a workspace. */
export function transcriptDir(root: string): string {
  const name = root.replace(/[^a-zA-Z0-9]/g, '-');
  return path.join(os.homedir(), '.claude', 'projects', name);
}

export function findLatestSession(root: string): string | undefined {
  const dir = transcriptDir(root);
  let best: string | undefined;
  let bestMtime = -1;
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue;
      const full = path.join(dir, f);
      const m = fs.statSync(full).mtimeMs;
      if (m > bestMtime) {
        bestMtime = m;
        best = full;
      }
    }
  } catch {
    return undefined;
  }
  return best;
}

function truncate(s: string, max = MAX_TEXT_CHARS): string {
  return s.length > max ? s.slice(0, max) + ' …' : s;
}

function summarizeToolInput(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const obj = input as Record<string, unknown>;
  for (const key of [
    'description',
    'command',
    'file_path',
    'path',
    'pattern',
    'query',
    'prompt',
    'skill',
    'url',
    'question',
  ]) {
    const v = obj[key];
    if (typeof v === 'string' && v.trim()) return truncate(v, 160);
  }
  const questions = obj.questions;
  if (Array.isArray(questions) && questions[0]?.question) {
    return truncate(String(questions[0].question), 160);
  }
  for (const [key, v] of Object.entries(obj)) {
    if (Array.isArray(v) && v.length > 0) return `${key} × ${v.length}`;
  }
  return '';
}

/** Strip system-reminder blocks Claude Code embeds in user message text. */
function cleanUserText(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<ide_[a-z_]+>[\s\S]*?<\/ide_[a-z_]+>/g, '')
    .trim();
}

function extractMessages(entry: any): ChatMessage[] {
  if (!entry || entry.isSidechain) return [];
  const time = Date.parse(entry.timestamp) || 0;
  const out: ChatMessage[] = [];
  const content = entry.message?.content;

  if (entry.type === 'user') {
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    if (Array.isArray(blocks)) {
      for (const b of blocks) {
        if (b?.type !== 'text' || typeof b.text !== 'string') continue;
        const text = cleanUserText(b.text);
        // skip pure command/meta payloads (e.g. <command-name>…)
        if (!text || text.startsWith('<')) continue;
        out.push({ time, kind: 'user', text: truncate(text) });
      }
    }
  } else if (entry.type === 'assistant' && Array.isArray(content)) {
    for (const b of content) {
      if (b?.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
        out.push({ time, kind: 'assistant', text: truncate(b.text.trim()) });
      } else if (b?.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
        out.push({ time, kind: 'thinking', text: truncate(b.thinking.trim(), 1500) });
      } else if (b?.type === 'tool_use') {
        out.push({
          time,
          kind: 'tool',
          tool: String(b.name ?? 'tool'),
          text: summarizeToolInput(b.input),
        });
      }
    }
  }
  return out;
}

/**
 * Incremental reader for one session transcript. readNew() consumes only the
 * bytes appended since the last call.
 */
export class SessionTail {
  readonly file: string;
  readonly id: string;
  title = '';
  messages: ChatMessage[] = [];
  /** messages dropped from the front of `messages` to honor the cap */
  startIndex = 0;
  private offset = 0;
  private partial = '';

  constructor(file: string) {
    this.file = file;
    this.id = path.basename(file, '.jsonl');
  }

  async readNew(): Promise<boolean> {
    let size: number;
    try {
      size = (await fs.promises.stat(this.file)).size;
    } catch {
      return false;
    }
    if (size < this.offset) {
      // file truncated/replaced — start over
      this.offset = 0;
      this.partial = '';
      this.messages = [];
      this.startIndex = 0;
    }
    if (size === this.offset) return false;

    const stream = fs.createReadStream(this.file, { start: this.offset, end: size - 1 });
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    this.offset = size;

    const data = this.partial + Buffer.concat(chunks).toString('utf8');
    const lines = data.split('\n');
    this.partial = lines.pop() ?? '';

    let added = false;
    for (const line of lines) {
      if (!line.trim()) continue;
      let entry: any;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry.type === 'ai-title' && typeof entry.aiTitle === 'string') {
        this.title = entry.aiTitle;
        added = true;
        continue;
      }
      for (const m of extractMessages(entry)) {
        this.messages.push(m);
        added = true;
      }
    }
    if (this.messages.length > MAX_MESSAGES) {
      this.startIndex += this.messages.length - MAX_MESSAGES;
      this.messages = this.messages.slice(-MAX_MESSAGES);
    }
    return added;
  }
}
