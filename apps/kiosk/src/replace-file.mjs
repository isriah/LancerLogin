import { rename } from "node:fs/promises";

const transient = new Set(["EPERM", "EACCES", "EBUSY"]);

/**
 * Moves a fully written temporary file over its target, as the protected kiosk stores save their state.
 *
 * On Linux, the kiosks' platform, this is exactly `rename`: any failure is thrown at once.
 *
 * Windows only (development machines, CI and the virtual kiosk): a rename fails with EPERM, EACCES or EBUSY while
 * another process has the source or the target open without delete sharing. Antivirus and the search indexer do that
 * for a few milliseconds right after a file is written, so a save that follows an earlier save of the same file can be
 * refused although nothing is wrong (ledger N9). Those codes are retried a few times, for about half a second in all;
 * a file that stays locked is still reported as the failure it is.
 */
export async function replaceFile(from, to, { platform = process.platform, renameFile = rename, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), attempts = 10 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try { return await renameFile(from, to); }
    catch (error) {
      if (platform !== "win32" || !transient.has(error?.code) || attempt >= attempts) throw error;
      await wait(Math.min(10 * attempt, 100));
    }
  }
}
