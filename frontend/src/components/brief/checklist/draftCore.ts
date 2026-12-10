/**
 * The checklist's field drafts without React (drafts.tsx wraps them), so
 * tests/checklist-ui.test.ts checks them. One rule, the Playbook's useDraft:
 * what is typed is the truth on screen. A server copy never overwrites a
 * field with unsaved or in-flight typing, never one that has focus, and never
 * with a copy older than the field's last saved answer (by the row's own
 * `updated_at`). Saves of one field don't overlap, except when the page is
 * going away (`sendNow`); a failed one stays unsaved, with the reason, until
 * the next change, blur or flush sends it again (no retry loop).
 */

export type FieldState = 'clean' | 'dirty' | 'saving' | 'error';

export interface FieldDraftIO {
  /** The server's copy now: the value as text ('' for null) and the row's updated_at. */
  server(): { value: string; stamp: string | null };
  /**
   * Sends the text; resolves to the row's new updated_at. Throw to refuse
   * (the message shows). It must start its request before its first await:
   * on pagehide nothing after the handler returns is sure to run.
   */
  save(text: string): Promise<string | null | undefined>;
  /** Idle autosave after this many ms; null = only on blur, Enter or flush. */
  delay(): number | null;
  /** The text, the state or the error changed. */
  changed(): void;
}

export class FieldDraft {
  text: string;
  state: FieldState = 'clean';
  error: string | null = null;
  private dirty = false;
  private focused = false;
  private running: Promise<boolean> | null = null;
  /** updated_at of this field's last saved answer: older server copies are stale. */
  private ack: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Counts sends: only the newest one's failure marks the field unsaved (an older one carried older text). */
  private sends = 0;

  constructor(private readonly io: FieldDraftIO) {
    this.text = io.server().value;
  }

  /** Takes the server's copy when nothing typed here is newer. */
  adopt(): void {
    if (this.dirty || this.running || this.focused) return;
    const { value, stamp } = this.io.server();
    if (this.ack && (stamp == null || stamp < this.ack)) return;
    if (this.text !== value) {
      this.text = value;
      this.io.changed();
    }
  }

  setText(v: string): void {
    this.text = v;
    this.dirty = true;
    if (this.state !== 'saving' && this.state !== 'error') this.state = 'dirty';
    this.clearTimer();
    const d = this.io.delay();
    if (d != null) this.timer = setTimeout(() => { void this.flush(); }, d);
    this.io.changed();
  }

  /** Sends what's unsaved after any save in flight; true when nothing is left unsaved. */
  async flush(): Promise<boolean> {
    this.clearTimer();
    while (this.running) await this.running;
    if (!this.dirty) return true;
    return this.send();
  }

  /**
   * The page is going away (a reload, the window closing): what's unsaved
   * goes now, without waiting for a save in flight or the idle timer; the
   * request is keepalive (api.ts), so it outlives the page. It's no longer
   * dirty once sent, so the unmount and blur that follow send nothing twice.
   */
  sendNow(): void {
    if (!this.dirty) return;
    this.clearTimer();
    void this.send();
  }

  focus(): void {
    this.focused = true;
  }

  blur(): void {
    this.focused = false;
    void this.flush().then(() => this.adopt());
  }

  /** The field leaves the screen: what's left is sent. */
  dispose(): void {
    this.clearTimer();
    if (this.dirty) void this.flush();
  }

  private async send(): Promise<boolean> {
    this.dirty = false;
    const sent = this.text;
    const n = ++this.sends;
    this.setState('saving');
    const p = (async () => {
      try {
        const s = await this.io.save(sent);
        if (s && (!this.ack || s > this.ack)) this.ack = s;
        if (n === this.sends) this.error = null;
        return true;
      } catch (e) {
        if (n === this.sends) {
          this.dirty = true;
          this.error = e instanceof Error ? e.message : String(e);
        }
        return false;
      }
    })();
    this.running = p;
    let ok = false;
    try {
      ok = await p;
      return ok;
    } finally {
      // A save sent past this one (sendNow) is still running: it owns the slot.
      if (this.running === p) this.running = null;
      this.setState(this.running ? 'saving' : this.dirty ? (ok ? 'dirty' : 'error') : 'clean');
      this.adopt();
    }
  }

  private setState(s: FieldState): void {
    this.state = s;
    this.io.changed();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

/** What a registered field offers the view. */
export interface DraftField {
  flush(): Promise<boolean>;
  sendNow(): void;
}

export interface DraftRegistry {
  register(f: DraftField): () => void;
  /** A one-click save (a choice, a mark, the bias) to wait for on lock. */
  track<T>(p: Promise<T>): Promise<T>;
  /** Sends every unsaved field and waits for every save; false when one didn't save. */
  flushAll(): Promise<boolean>;
  /** The page is going away: every unsaved field is sent at once (FieldDraft.sendNow). */
  sendAllNow(): void;
}

export function createDraftRegistry(): DraftRegistry {
  const fields = new Set<DraftField>();
  const inflight = new Set<Promise<unknown>>();
  return {
    register(f) {
      fields.add(f);
      return () => { fields.delete(f); };
    },
    track(p) {
      inflight.add(p);
      const done = () => { inflight.delete(p); };
      p.then(done, done);
      return p;
    },
    async flushAll() {
      const results = await Promise.all([...fields].map((f) => f.flush()));
      await Promise.allSettled([...inflight]);
      return results.every(Boolean);
    },
    sendAllNow() {
      for (const f of fields) f.sendNow();
    },
  };
}

/**
 * What a page-lifecycle event asks of the drafts. A reload or a closing
 * window fires beforeunload and pagehide: the page may be gone before a
 * waiting save would start, so everything goes now. A hidden page (the
 * window minimised, another tab) keeps running: the ordinary flush, which
 * waits for a save in flight so two saves of one field never race.
 */
export function lifecycleAction(type: string, visibility: string): 'now' | 'flush' | null {
  if (type === 'pagehide' || type === 'beforeunload') return 'now';
  if (type === 'visibilitychange' && visibility === 'hidden') return 'flush';
  return null;
}
