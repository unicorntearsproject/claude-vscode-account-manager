import { SessionEntry } from "./types";

/** Lets the window in use show the notification; the others only step in if none is. */
export const UNFOCUSED_DELAY_MS = 1500;

export interface NotifierDeps {
  enabled: () => boolean;
  focused: () => boolean;
  /** True for one window only, per key. */
  claim: (key: string) => boolean;
  show: (session: SessionEntry) => void;
}

/** Announces each session once, across all windows, when it starts to wait for the user. */
export class Notifier {
  /** Undefined until the first list: what waits already is no news. */
  private waiting?: Map<string, SessionEntry>;
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(private readonly deps: NotifierDeps) {}

  update(sessions: SessionEntry[]): void {
    const before = this.waiting;
    this.waiting = new Map(sessions.filter((s) => s.state === "needs").map((s) => [s.id, s]));
    if (!before || !this.deps.enabled()) return;
    for (const session of this.waiting.values()) {
      if (before.has(session.id)) continue;
      if (this.deps.focused()) {
        this.announce(session);
        continue;
      }
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        if (this.waiting?.has(session.id)) this.announce(session); // not answered meanwhile
      }, UNFOCUSED_DELAY_MS);
      this.timers.add(timer);
    }
  }

  dispose(): void {
    for (const timer of this.timers) clearTimeout(timer);
  }

  private announce(session: SessionEntry): void {
    if (this.deps.claim(`${session.id}:${session.at}`)) this.deps.show(session);
  }
}
