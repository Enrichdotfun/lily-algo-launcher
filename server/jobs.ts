// Durable job store for live executions. A live run can take minutes; instead of
// holding it on one HTTP request (which orphans the spend if the socket drops),
// we run it in the background, persist progress to disk, and let the client poll.
// Also the idempotency layer: the same key never starts a second run.

import { mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

export type JobStatus = "running" | "done" | "failed";
export type Job = {
  id: string;
  key?: string;
  status: JobStatus;
  startedAt: string;
  finishedAt?: string;
  result?: unknown;
  error?: string;
  log: unknown[];
};

export class JobStore {
  private mem = new Map<string, Job>();
  constructor(private dir: string) {}
  private file(id: string) { return path.join(this.dir, `${id}.json`); }
  private async persist(job: Job) {
    try {
      if (!existsSync(this.dir)) await mkdir(this.dir, { recursive: true });
      await writeFile(this.file(job.id), JSON.stringify(job, null, 2));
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
