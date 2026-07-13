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
  prompts: Prompt[] = [];

  constructor(storageDir: string, file?: string) {
    this.file = file ?? path.join(storageDir, 'prompts.json');
  }

  async load(): Promise<void> {
    try {
      const parsed = JSON.parse(await fs.promises.readFile(this.file, 'utf8'));
      if (Array.isArray(parsed)) this.prompts = parsed;
    } catch {
      this.prompts = []; // first run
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
    await fs.promises.mkdir(path.dirname(this.file), { recursive: true });
    await fs.promises.writeFile(this.file, JSON.stringify(this.prompts, null, 2));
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
    this.prompts.unshift(prompt);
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
