import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

export interface Prompt {
  id: string;
  title: string;
  text: string;
  createdAt: number;
  updatedAt: number;
}

/** Matches a `{{name}}` placeholder; the name is trimmed by the callers below. */
const TOKEN_RE = /\{\{([^{}]*)\}\}/g;

/**
 * Distinct `{{name}}` placeholders in a prompt, in order of first appearance.
 * Names are trimmed, so `{{ a }}` and `{{a}}` are the same token.
 */
export function extractTokens(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(TOKEN_RE)) {
    const name = m[1].trim();
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * Matches an inline `[MARKER]` placeholder — an all-caps bracketed word like
 * `[STORY]` or `[FILE PATH]`. A `](` sequence is a markdown link, not a marker.
 */
export const INLINE_MARKER_RE = /\[[A-Z][A-Z0-9 _-]*\](?!\()/;

/** True when the text contains an inline `[MARKER]` the user still has to fill in. */
export function hasInlineMarker(text: string): boolean {
  return INLINE_MARKER_RE.test(text);
}

/** Replace every `{{name}}` occurrence with values[name]; unknown tokens are left as-is. */
export function fillTokens(text: string, values: Record<string, string>): string {
  return text.replace(TOKEN_RE, (whole, raw: string) => {
    const name = raw.trim();
    return Object.prototype.hasOwnProperty.call(values, name) ? values[name] : whole;
  });
}

/**
 * Serialize prompts in the format parsePromptsMarkdown reads back: a `## title`
 * heading before every prompt, so a prompt's paragraphs can only be attributed to
 * its own heading. (A prompt whose text has blank lines still re-imports as several
 * prompts — the importer splits paragraphs; see the README caveat.)
 */
export function formatPromptsMarkdown(prompts: { title: string; text: string }[]): string {
  return prompts.map((p) => `## ${p.title}\n\n${p.text.trim()}\n\n`).join('');
}

/**
 * Bulk-import parser for a prompts.md-style file: #/## headings name the
 * prompts, and each blank-line-separated paragraph under a heading becomes its
 * own prompt (headings with several paragraphs get " (2)", " (3)" suffixes).
 */
export function parsePromptsMarkdown(md: string): { title: string; text: string }[] {
  const out: { title: string; text: string }[] = [];
  let title = '';
  let count = 0;
  let buf: string[] = [];
  const flush = () => {
    const text = buf.join('\n').trim();
    buf = [];
    if (!text) return;
    count++;
    out.push({ title: count > 1 ? `${title} (${count})` : title || 'Untitled', text });
  };
  for (const line of md.split('\n')) {
    const heading = line.match(/^#{1,3}\s+(.*)$/);
    if (heading) {
      flush();
      title = heading[1].trim();
      count = 0;
      continue;
    }
    if (line.trim() === '') {
      flush();
      continue;
    }
    buf.push(line);
  }
  flush();
  return out;
}

/** Prompt library persisted as prompts.json in the extension's global storage. */
export class PromptStore {
  private readonly file: string;
  /** exact bytes of our last read/write, so a reload can tell "someone else wrote this" */
  private lastRead = '';
  prompts: Prompt[] = [];

  constructor(storageDir: string, file?: string) {
    this.file = file ?? path.join(storageDir, 'prompts.json');
  }

  get filePath(): string {
    return this.file;
  }

  async load(): Promise<void> {
    try {
      const raw = await fs.promises.readFile(this.file, 'utf8');
      this.lastRead = raw;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) this.prompts = parsed;
    } catch {
      this.prompts = []; // first run
    }
  }

  /**
   * Re-read the file if another window wrote it; true when the in-memory list changed.
   * The library is global storage shared by every VS Code window, so each panel has to
   * follow the file rather than trust its own copy.
   */
  async reloadIfChanged(): Promise<boolean> {
    let raw: string;
    try {
      raw = await fs.promises.readFile(this.file, 'utf8');
    } catch {
      return false;
    }
    if (raw === this.lastRead) return false; // our own write, or a no-op touch
    this.lastRead = raw;
    try {
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return false;
      this.prompts = parsed;
      return true;
    } catch {
      return false; // mid-write / corrupt: keep what we have, the next event re-reads
    }
  }

  /** Append all prompts found in markdown text; returns how many were added. */
  async importMarkdown(md: string): Promise<number> {
    const now = Date.now();
    const imported = parsePromptsMarkdown(md).map((p, i) => ({
      id: crypto.randomUUID(),
      title: p.title,
      text: p.text,
      createdAt: now + i,
      updatedAt: now + i,
    }));
    this.prompts.push(...imported);
    await this.save();
    return imported.length;
  }

  private async save(): Promise<void> {
    const raw = JSON.stringify(this.prompts, null, 2);
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    await fs.promises.writeFile(this.file, raw);
    this.lastRead = raw;
  }

  async add(title: string, text: string): Promise<Prompt> {
    const now = Date.now();
    const prompt: Prompt = {
      id: crypto.randomUUID(),
      title: title.trim() || 'Untitled',
      text,
      createdAt: now,
      updatedAt: now,
    };
    this.prompts.push(prompt);
    await this.save();
    return prompt;
  }

  async update(id: string, title: string, text: string): Promise<void> {
    const p = this.prompts.find((x) => x.id === id);
    if (!p) return;
    p.title = title.trim() || 'Untitled';
    p.text = text;
    p.updatedAt = Date.now();
    await this.save();
  }

  async remove(id: string): Promise<void> {
    this.prompts = this.prompts.filter((x) => x.id !== id);
    await this.save();
  }

  /** Apply a full ordering by id; ids not listed keep their relative order at the end. */
  async reorder(ids: string[]): Promise<void> {
    const byId = new Map(this.prompts.map((p) => [p.id, p]));
    const next: Prompt[] = [];
    for (const id of ids) {
      const p = byId.get(id);
      if (p) {
        next.push(p);
        byId.delete(id);
      }
    }
    next.push(...byId.values());
    this.prompts = next;
    await this.save();
  }
}
