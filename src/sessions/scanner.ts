import * as fs from "fs";
import * as path from "path";
import { readAppended, readEnds } from "./reader";
import { readRunning } from "./running";
import { applyLines, newFacts, SessionFacts, toEntry } from "./transcript";
import { SessionEntry } from "./types";

interface Tracked {
  facts: SessionFacts;
  size: number;
  offset: number;
}

const SESSION_FILE = /^([0-9a-fA-F-]{36})\.jsonl$/;

/** Reads the session files of one Claude config folder. Read-only. */
export class SessionScanner {
  private readonly files = new Map<string, Tracked>();

  constructor(
    private readonly projectsDir: string,
    private readonly runningDir: string
  ) {}

  /** Project folders to watch. */
  projectDirs(): string[] {
    try {
      return fs
        .readdirSync(this.projectsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => path.join(this.projectsDir, e.name));
    } catch {
      return [];
    }
  }

  /** Looks at every session file; only changed ones are read. */
  async scanAll(): Promise<void> {
    const seen = new Set<string>();
    for (const dir of this.projectDirs()) {
      let names: string[];
      try {
        names = await fs.promises.readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!SESSION_FILE.test(name)) continue;
        const file = path.join(dir, name);
        seen.add(file);
        await this.scanFile(file);
      }
    }
    for (const file of this.files.keys()) if (!seen.has(file)) this.files.delete(file);
  }

  /** Reads one file if it is a session file that changed. */
  async scanFile(file: string): Promise<void> {
    const id = SESSION_FILE.exec(path.basename(file))?.[1];
    if (!id) return;
    try {
      const { size } = await fs.promises.stat(file);
      const known = this.files.get(file);
      if (known && known.size === size) return;
      const read = known ? await readAppended(file, size, known.offset) : await readEnds(file, size);
      const facts = known?.facts ?? newFacts(id);
      if (read.restarted) facts.pending.clear();
      applyLines(facts, read.lines);
      this.files.set(file, { facts, size, offset: read.offset });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") this.files.delete(file);
    }
  }

  entries(now = Date.now()): SessionEntry[] {
    const running = readRunning(this.runningDir);
    const byId = new Map<string, SessionEntry>();
    for (const { facts } of this.files.values()) {
      const entry = toEntry(facts, running.get(facts.id), now);
      const other = entry && byId.get(entry.id);
      if (entry && (!other || other.at < entry.at)) byId.set(entry.id, entry);
    }
    return [...byId.values()].sort((a, b) => b.at - a.at);
  }
}
