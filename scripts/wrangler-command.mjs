// How the recovery and D1 maintenance scripts start Wrangler: this Node running Wrangler's own JS entry point, never
// `npx.cmd` (Node 24 refuses to spawn a .cmd file without a shell, EINVAL) and never a shell (cmd.exe would expand `%` in
// an email and mangle the quoting of SQL passed as one argument).
import { fileURLToPath } from "node:url";

export const wranglerEntryPoint = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));

/** The executable and arguments for `wrangler <args>`, to pass to spawn with `shell: false`. */
export function wranglerSpawn(args) {
  return { command: process.execPath, args: [wranglerEntryPoint, ...args] };
}
