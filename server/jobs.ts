// Durable job store for live executions. A live run can take minutes; instead of
// holding it on one HTTP request (which orphans the spend if the socket drops),
// we run it in the background, persist progress to disk, and let the client poll.
// Also the idempotency layer: the same key never starts a second run.

import { mkdir, writeFile, readFile, readdir, rename } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

export type JobStatus = "running" | "done" | "failed" | "interrupted";
export type Job = {
  id: string;
  key?: string;
  status: JobStatus;
  startedAt: string;
  finishedAt?: string;
  result?: unknown;
  error?: string;
  log: unknown[];
  checkpoint?: { mint?: string; done?: string[]; spentSol?: number }; // resume anchor: mint + completed action keys + cumulative spend
};

export class JobStore {
  private mem = new Map<string, Job>();
  private hydrated = false;
  constructor(private dir: string) {}
  private file(id: string) { return path.join(this.dir, `${id}.json`); }

  /** Load every persisted job into memory ONCE at boot so the idempotency layer
   *  (findByKey) survives a restart/crash — the exact case it exists to protect
   *  against. Any job still marked "running" was orphaned when its process died:
   *  mark it "interrupted" so a same-key retry dedupes to it (NOT a fresh launch)
   *  and the operator can reconcile on-chain before re-spending. */
  async hydrate(): Promise<{ loaded: number; interrupted: number }> {
    if (this.hydrated) return { loaded: this.mem.size, interrupted: 0 };
    let loaded = 0, interrupted = 0;
    if (existsSync(this.dir)) {
      for (const f of await readdir(this.dir).catch(() => [] as string[])) {
        if (!f.endsWith(".json")) continue;
        try {
          const j = JSON.parse(await readFile(path.join(this.dir, f), "utf8")) as Job;
          if (j.status === "running") {
            j.status = "interrupted";
            j.error = j.error ?? "Process restarted while this run was in flight — reconcile on-chain before retrying.";
            j.finishedAt = j.finishedAt ?? new Date().toISOString();
            interrupted += 1;
            await this.persist(j);
          }
          this.mem.set(j.id, j);
          loaded += 1;
        } catch { /* skip corrupt */ }
      }
    }
    this.hydrated = true;
    return { loaded, interrupted };
  }
  private writeSeq = 0;
  private async persist(job: Job) {
    try {
      if (!existsSync(this.dir)) await mkdir(this.dir, { recursive: true });
      // ATOMIC write: a fast run fires many un-awaited persist() calls; writing the file
      // in place let two concurrent writes interleave and corrupt the JSON (observed: a
      // job file with two spliced objects). Write a unique temp, then rename (atomic on
      // the same fs) so a reader only ever sees one complete object.
      this.writeSeq += 1;
      const tmp = `${this.file(job.id)}.${process.pid}.${this.writeSeq}.tmp`;
      await writeFile(tmp, JSON.stringify(job, null, 2));
      await rename(tmp, this.file(job.id));
    } catch { /* disk best-effort; mem is source of truth in-process */ }
  }

  create(id: string, key?: string): Job {
    const job: Job = { id, key, status: "running", startedAt: new Date().toISOString(), log: [] };
    this.mem.set(id, job);
    void this.persist(job);
    return job;
  }
  get(id: string): Job | undefined { return this.mem.get(id); }
  findByKey(key: string): Job | undefined {
    for (const j of this.mem.values()) if (j.key === key) return j;
    return undefined;
  }
  append(id: string, entry: unknown) {
    const j = this.mem.get(id);
    if (!j) return;
    j.log.push(entry);
    void this.persist(j);
  }
  checkpoint(id: string, patch: { mint?: string }) {
    const j = this.mem.get(id);
    if (!j) return;
    j.checkpoint = { ...j.checkpoint, ...patch };
    void this.persist(j);
  }
  /** Flip an interrupted job back to running so a resume can continue its log/id. */
  resume(id: string) {
    const j = this.mem.get(id);
    if (!j) return;
    j.status = "running";
    j.error = undefined;
    j.finishedAt = undefined;
    void this.persist(j);
  }
  finish(id: string, status: JobStatus, result: unknown, error?: string) {
    const j = this.mem.get(id);
    if (!j) return;
    j.status = status;
    j.result = result;
    j.error = error;
    j.finishedAt = new Date().toISOString();
    void this.persist(j);
  }
  /** All jobs (disk + memory), newest first — for the launch history. */
  async list(limit = 50): Promise<Job[]> {
    const byId = new Map<string, Job>();
    if (existsSync(this.dir)) {
      for (const f of await readdir(this.dir).catch(() => [] as string[])) {
        if (!f.endsWith(".json")) continue;
        try { const j = JSON.parse(await readFile(path.join(this.dir, f), "utf8")) as Job; byId.set(j.id, j); } catch { /* skip corrupt */ }
      }
    }
    for (const j of this.mem.values()) byId.set(j.id, j); // memory is fresher
    return [...byId.values()].sort((a, b) => (b.startedAt || "").localeCompare(a.startedAt || "")).slice(0, limit);
  }

  /** Read from disk when not in memory (e.g. after a server restart). */
  async getPersisted(id: string): Promise<Job | undefined> {
    const mem = this.mem.get(id);
    if (mem) return mem;
    if (!/^[a-zA-Z0-9-]+$/.test(id)) return undefined; // no path traversal
    try { return JSON.parse(await readFile(this.file(id), "utf8")) as Job; } catch { return undefined; }
  }
}
