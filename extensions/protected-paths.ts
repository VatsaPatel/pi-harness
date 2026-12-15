import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const ALLOWED_ENV = /(^|\/)\.env\.(example|sample|template|dist)$/i;
const BLOCKED_PATTERNS = [
  /(^|\/)\.env($|\.)/i,
  /(^|\/)credentials\.json$/i,
  /(^|\/)\.honcho\/config\.json$/i,
  /(^|\/)\.pi\/agent\/auth\.json$/i,
  /(^|\/)\.claude\/settings\.local\.json$/i,
  /\.(pem|key|p12)$/i,
];

function resolveSafe(rawPath: string, cwd: string): string {
  const expanded = rawPath.startsWith("~/") ? path.join(os.homedir(), rawPath.slice(2)) : rawPath;
  const abs = path.resolve(cwd || process.cwd(), expanded);
  try {
    return fs.realpathSync(abs);
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs));
    } catch {
      return abs;
    }
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", (event: any, ctx: any) => {
    const name = event?.toolName;
    if (name !== "write" && name !== "edit") return;
    const raw = String(event?.input?.path || "");
    if (!raw) return;
    const resolved = resolveSafe(raw, ctx?.cwd || process.cwd());
    if (ALLOWED_ENV.test(resolved)) return;
    for (const rx of BLOCKED_PATTERNS) {
      if (rx.test(resolved)) {
        return { block: true, reason: `Blocked ${name} on protected secret/config path: ${resolved}` };
      }
    }
  });
}
