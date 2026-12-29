/**
 * Local-server background job-nudge cron (Next.js instrumentation hook).
 * Runs only on the Node.js runtime outside Vercel, so stuck, soft-held, or
 * retryable jobs automatically finish in the background without manual nudging.
 */
let started = false;

export async function register() {
  if (started) return;
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) return;
  if (/^(0|off|false|no)$/i.test(process.env.LOCAL_NUDGE_CRON ?? "on")) return;
  started = true;

  const intervalMs = Math.max(60_000, Number(process.env.LOCAL_NUDGE_INTERVAL_MS || 5 * 60_000));
  const maxAdvance = Math.max(1, Number(process.env.LOCAL_NUDGE_MAX || 2));
  let running = false;
  let lastGcAt = 0;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const { runJobNudge } = await import("./lib/job-nudge");
      const r = await runJobNudge({ maxAdvance });
      if (r.advanced.length || r.retried.length || r.superseded.length || r.errors.length) {
        console.log(
          `[local-cron] nudge: scanned=${r.scanned} advanced=${r.advanced.length} retried=${r.retried.length} superseded=${r.superseded.length} errors=${r.errors.length}`,
        );
      }
      // Run R2 GC every 6 hours, or immediately if storage hit the 7 GB cap.
      const now = Date.now();
      if (r.blobWritable === false || now - lastGcAt > 6 * 3600_000) {
        lastGcAt = now;
        const { runBlobGc } = await import("./lib/blob-gc");
        const gc = await runBlobGc({ dryRun: false, orphans: true });
        if (gc.freedMb > 0 || gc.deleted.superseded > 0) {
          console.log(`[local-cron] blob-gc: freed=${gc.freedMb}MB deleted=${JSON.stringify(gc.deleted)} failed=${gc.failed}`);
        }
      }
    } catch (e) {
      console.warn("[local-cron] nudge failed:", (e as Error).message);
    } finally {
      running = false;
    }
  };

  console.log(`[local-cron] scheduled job-nudge every ${Math.round(intervalMs / 1000)}s (maxAdvance=${maxAdvance})`);
  setTimeout(tick, 30_000).unref();
  setInterval(tick, intervalMs).unref();
}
