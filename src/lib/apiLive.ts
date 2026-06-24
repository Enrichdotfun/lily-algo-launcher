// LIVE execution + private-key import client. This module is imported ONLY behind
// `import.meta.env.DEV` (see useBackend / LaunchPanel), so Vite excludes it from the
// production bundle entirely — the public deploy contains NO /api/execute,
// /api/wallets/import, or "secretKey" references. Keeps the public site purely a
// simulator with no credential-collection or spend surface.

import { j, jsonPost, type AuditResult, type LiveResult, type RealWallet } from "@/lib/api";
import type { ExecutePlan } from "@/lib/plan";

export type FundResult = { funded: number; total: number; results: { toId: string; sol: number; signature?: string; error?: string }[] };
export type LaunchLogEntry = { kind: string } & Record<string, unknown>;
export type LaunchSummary = { id: string; status: string; startedAt: string; finishedAt?: string; ok: boolean | null; mint: string; name: string; symbol: string; log: LaunchLogEntry[] };

export const apiLive = {
  fund: (fromId: string, transfers: { toId: string; sol: number }[]) =>
    j<FundResult>("/api/wallets/fund", jsonPost({ fromId, transfers })),
  exportWallets: () => j<{ updatedAt: string; wallets: unknown[] }>("/api/wallets/export", jsonPost({})),
  recover: (mainId: string) => j<{ rows: { wallet: string; soldBags: number; sweptSol: number; error?: string }[]; totalSwept: number; mainBefore: number; mainAfter: number; bagsSold: number }>("/api/wallets/recover", jsonPost({ mainId })),
  importKey: async (secretKey: string): Promise<{ created: RealWallet[]; duplicate?: boolean }> => {
    const res = await fetch("/api/wallets/import", jsonPost({ secretKey }));
    const body = await res.json().catch(() => ({ error: "import failed" }));
    if (!res.ok) throw new Error(body.error || "import failed");
    return body as { created: RealWallet[]; duplicate?: boolean };
  },
  audit: (plan: ExecutePlan) => j<AuditResult>("/api/execute", jsonPost({ plan, mode: "audit" })),
  launches: () => j<{ launches: LaunchSummary[] }>("/api/launches"),
  // live runs are async jobs: submit, then poll to completion (survives a dropped
  // socket; idempotencyKey makes a resubmit return the SAME run, never double-launch).
  executeLiveJob: async (plan: ExecutePlan, idempotencyKey: string): Promise<LiveResult> => {
    const start = await j<{ jobId: string; status: string }>("/api/execute", jsonPost({ plan, mode: "live", idempotencyKey }));
    for (let i = 0; i < 360; i += 1) { // ~12 min at 2s
      await new Promise((r) => setTimeout(r, 2000));
      const job = await j<{ status: string; result?: LiveResult; error?: string }>(`/api/execute/${start.jobId}`);
      if (job.status === "failed") throw new Error(job.error || "execution failed");
      if (job.status === "done") return job.result as LiveResult;
    }
    throw new Error("execution timed out (still running on the backend — check the job)");
  },
};
