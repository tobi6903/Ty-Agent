/**
 * Limits what a command can touch, using the macOS sandbox. Writes are allowed
 * only in the project, temporary folders and package caches, and folders that
 * usually hold secrets cannot be read. The network stays open.
 */
import { spawnSync } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { tyHome } from "../session/session.js"

const SECRETS = [".ssh", ".aws", ".gnupg", ".pi", ".claude", ".netrc", ".config/gh", ".config/gcloud", ".kube", ".docker", "Library/Keychains"]
const CACHES = [".npm", ".cache", "Library/Caches"]

// Tried, not just looked for: a sandbox cannot be applied inside another one, as
// when Ty runs a project's tests that start Ty. The outer limits still hold then.
export const sandboxAvailable = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")
    && spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"]).status === 0

const real = (path: string) => {
    try { return realpathSync(path) } catch { return path }
}
const quote = (path: string) => `"${path.replace(/["\\]/g, "\\$&")}"`
const under = (paths: string[]) => paths.map(p => `(subpath ${quote(real(p))})`).join(" ")

/** Later rules win, so the refusals come last. */
export function profile(project: string): string {
    const writable = [project, tmpdir(), "/private/tmp", "/private/var/folders", ...CACHES.map(c => join(homedir(), c))]
    const secret = [...SECRETS.map(s => join(homedir(), s)), tyHome()]
    // Git runs these later, outside the sandbox.
    const gitTraps = [join(project, ".git", "hooks"), join(project, ".git", "config")]
    return [
        "(version 1)",
        "(allow default)",
        "(deny file-write*)",
        `(allow file-write* ${under(writable)} (literal "/dev/null") (literal "/dev/zero") (regex "^/dev/tty") (regex "^/dev/fd/"))`,
        `(deny file-write* ${under(gitTraps)})`,
        `(deny file-read* file-write* ${under(secret)})`,
    ].join("\n")
}
