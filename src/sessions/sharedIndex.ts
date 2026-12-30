import * as fs from "fs";
import * as path from "path";
import { SharedPolling } from "../pollLease";
import { readJsonObject, writeJsonAtomic } from "../sharedConfig";
import { cleanLeftovers } from "./running";
import { SessionScanner } from "./scanner";
import { INDEX_VERSION, SessionEntry } from "./types";

export interface SharedIndexOptions {
  /** The shared Claude config folder (~/.claude). */
  configDir: string;
  /** This feature's folder in the extension's storage. */
  storeDir: string;
  cleanLeftovers: () => boolean;
  log: (message: string) => void;
  onChange: (sessions: SessionEntry[]) => void;
}

const TICK_MS = 5_000;
const LEASE_MS = 20_000;
const FULL_SCAN_MS = 60_000;
const PUBLISH_GAP_MS = 1_500;
const INDEX_FILE = "sessions-index.json";

/**
 * The session list of this machine, read by one window for all of them.
 *
 * Windows that show sessions compete for a lease (the one usage polling uses, in another
 * folder). The holder watches and reads Claude Code's files and writes the list to one small
 * file; the others only read that file.
 */
export class SharedIndex {
  private readonly lease: SharedPolling;
  private readonly indexFile: string;
  private scanner?: SessionScanner;
  private watchers = new Map<string, fs.FSWatcher>();
  private readonly dirty = new Set<string>();
  private tickTimer?: NodeJS.Timeout;
  private publishTimer?: NodeJS.Timeout;
  private storeWatcher?: fs.FSWatcher;
  private lastFullScan = 0;
  private published = "";
  private lastRead = "";
  private busy = false;
  private stopped = false;

  constructor(private readonly options: SharedIndexOptions) {
    this.lease = new SharedPolling(options.storeDir);
    this.indexFile = path.join(options.storeDir, INDEX_FILE);
  }

  start(): void {
    fs.mkdirSync(this.options.storeDir, { recursive: true });
    this.readIndex();
    try {
      this.storeWatcher = fs.watch(this.options.storeDir, (_event, name) => {
        if (name === INDEX_FILE) this.readIndex();
      });
      this.storeWatcher.on("error", () => undefined); // the tick reads it too
    } catch (e) {
      this.options.log(`Cannot watch the session list, checking it regularly instead: ${(e as Error).message}`);
    }
    this.tickTimer = setInterval(() => void this.tick(), TICK_MS);
    void this.tick();
  }

  dispose(): void {
    this.stopped = true;
    clearInterval(this.tickTimer);
    clearTimeout(this.publishTimer);
    this.storeWatcher?.close();
    if (this.scanner) {
      this.stopLeading();
      this.lease.release();
    }
  }

  private async tick(): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      if (!this.lease.acquire(LEASE_MS)) {
        if (this.scanner) this.stopLeading();
        this.readIndex();
        return;
      }
      if (!this.scanner) this.startLeading();
      if (Date.now() - this.lastFullScan >= FULL_SCAN_MS) {
        this.lastFullScan = Date.now();
        await this.scanner?.scanAll();
        this.watchFolders();
      }
      await this.publish(); // also when nothing was written: states change with time
    } catch (e) {
      this.options.log(`Reading the sessions failed: ${(e as Error).stack ?? e}`);
    } finally {
      this.busy = false;
    }
  }

  private startLeading(): void {
    const { configDir, log } = this.options;
    const runningDir = path.join(configDir, "sessions");
    this.scanner = new SessionScanner(path.join(configDir, "projects"), runningDir);
    this.lastFullScan = 0;
    this.published = "";
    log("This window reads the sessions for all windows.");
    if (this.options.cleanLeftovers()) {
      const removed = cleanLeftovers(runningDir);
      if (removed > 0) log(`Removed the leftover files of ${removed} ended sessions.`);
    }
  }

  private stopLeading(): void {
    for (const w of this.watchers.values()) w.close();
    this.watchers.clear();
    this.dirty.clear();
    clearTimeout(this.publishTimer);
    this.publishTimer = undefined;
    this.scanner = undefined;
  }

  /** One watcher per project folder, not recursive: subfolders hold tool output, not sessions. */
  private watchFolders(): void {
    if (!this.scanner || this.stopped) return;
    const folders = new Set([path.join(this.options.configDir, "sessions"), ...this.scanner.projectDirs()]);
    for (const [dir, w] of this.watchers) {
      if (!folders.has(dir)) {
        w.close();
        this.watchers.delete(dir);
      }
    }
    for (const dir of folders) {
      if (this.watchers.has(dir)) continue;
      try {
        const w = fs.watch(dir, (_event, name) => {
          if (name) this.dirty.add(path.join(dir, name));
          this.schedulePublish();
        });
        w.on("error", () => {
          w.close();
          this.watchers.delete(dir); // the next full scan tries again
        });
        this.watchers.set(dir, w);
      } catch {
        /* the full scan still finds changes */
      }
    }
  }

  /** Soon, and through the tick, so files are never read by two runs at once. */
  private schedulePublish(): void {
    this.publishTimer ??= setTimeout(() => {
      this.publishTimer = undefined;
      if (this.busy) this.schedulePublish();
      else void this.tick();
    }, PUBLISH_GAP_MS);
  }

  private async publish(): Promise<void> {
    const scanner = this.scanner;
    if (!scanner) return;
    const files = [...this.dirty];
    this.dirty.clear();
    for (const file of files) await scanner.scanFile(file);
    if (this.scanner !== scanner || this.stopped) return; // gave up the lead meanwhile
    const sessions = scanner.entries();
    const text = JSON.stringify(sessions);
    if (text === this.published) return;
    this.published = text;
    writeJsonAtomic(this.indexFile, { version: INDEX_VERSION, sessions });
    this.lastRead = text;
    this.options.onChange(sessions);
  }

  private readIndex(): void {
    if (this.scanner || this.stopped) return;
    const raw = readJsonObject(this.indexFile);
    if (raw?.version !== INDEX_VERSION || !Array.isArray(raw.sessions)) return;
    const text = JSON.stringify(raw.sessions);
    if (text === this.lastRead) return;
    this.lastRead = text;
    this.options.onChange(raw.sessions as SessionEntry[]);
  }
}
