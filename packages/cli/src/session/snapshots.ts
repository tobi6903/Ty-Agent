/**
 * Snapshots of the project, kept in a private git repository under ~/.ty-agent.
 * The project's own git repository, if it has one, is never touched.
 */
import { execFile } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { tyHome } from "./session.js"
import { isInside } from "../tools/tools.js"

export interface Snapshot {
    tree: string
    /** Ignored files that existed then. Undo must never delete these. */
    ignored: string[]
}

export interface UndoPlan {
    before: string
    remove: string[]
    restore: string[]
    /** Changed again since the turn, so left as they are. */
    skipped: string[]
}

export interface Snapshots {
    take(): Promise<Snapshot>
    changed(since: Snapshot): Promise<string[]>
    plan(before: Snapshot, after?: string): Promise<UndoPlan>
    apply(plan: UndoPlan): Promise<void>
    /** Lines added plus removed between two trees. */
    lines(from: string, to: string): Promise<number>
    /** Deletes the saved snapshots. */
    discard(): void
}

const exists = (path: string) => {
    try { lstatSync(path); return true } catch { return false }
}

export function createSnapshots(cwd: string): Snapshots {
    const gitDir = join(tyHome(), "snapshots", encodeURIComponent(cwd))

    function git(...args: string[]): Promise<string> {
        const env = {
            ...process.env,
            GIT_DIR: gitDir,
            GIT_WORK_TREE: cwd,
            GIT_INDEX_FILE: join(gitDir, "index"),
            // The user's git settings must not change what gets saved.
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_LITERAL_PATHSPECS: "1",
        }
        return new Promise((done, fail) => {
            execFile("git", args, { cwd, env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) =>
                error ? fail(new Error(stderr.trim() || error.message)) : done(stdout))
        })
    }

    async function init() {
        if (isInside(cwd, homedir())) throw new Error("this directory contains your whole home folder")
        if (isInside(cwd, tyHome())) throw new Error("this directory contains Ty-agent's own data")
        if (existsSync(join(gitDir, "HEAD"))) return
        mkdirSync(gitDir, { recursive: true, mode: 0o700 })
        await git("init", "--quiet")
        mkdirSync(join(gitDir, "info"), { recursive: true })
        writeFileSync(join(gitDir, "info", "exclude"), "node_modules/\ndist/\n.venv/\nvenv/\n__pycache__/\n")
        // Save and restore exact bytes, whatever .gitattributes says.
        writeFileSync(join(gitDir, "info", "attributes"), "* -text -filter -ident -working-tree-encoding\n")
    }

    async function writeTree(): Promise<string> {
        await init()
        await git("add", "--all")
        return (await git("write-tree")).trim()
    }

    /** Path to status (A, M, D...) for everything that differs. */
    async function diff(from: string, to: string): Promise<Map<string, string>> {
        const fields = (await git("diff-tree", "-r", "-z", "--no-renames", from, to)).split("\0")
        const changes = new Map<string, string>()
        for (let i = 0; i + 1 < fields.length; i += 2) {
            const [oldMode, newMode, , , status] = fields[i]!.slice(1).split(" ")
            // 160000 is a nested repository: its files are not in the snapshot.
            if (oldMode !== "160000" && newMode !== "160000") changes.set(fields[i + 1]!, status!)
        }
        return changes
    }

    return {
        async lines(from, to) {
            const stat = await git("diff-tree", "-r", "--numstat", "--no-renames", from, to)
            // Binary files show "-" and count as one line.
            return stat.trim().split("\n").filter(Boolean).reduce((sum, row) => {
                const [added, removed] = row.split("\t")
                return sum + (added === "-" ? 1 : Number(added) + Number(removed))
            }, 0)
        },

        discard() {
            rmSync(gitDir, { recursive: true, force: true })
        },

        async take() {
            const tree = await writeTree()
            const ignored = await git("ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory")
            return { tree, ignored: ignored.split("\0").filter(Boolean) }
        },

        async changed(since) {
            return [...(await diff(since.tree, await writeTree())).keys()]
        },

        async plan(before, after) {
            const now = await writeTree()
            const turn = await diff(before.tree, after ?? now)
            const later = after ? await diff(after, now) : new Map<string, string>()
            const stillChanged = await diff(before.tree, now)
            const wasIgnored = (path: string) =>
                before.ignored.some(i => i.endsWith("/") ? path.startsWith(i) : path === i)

            const plan: UndoPlan = { before: before.tree, remove: [], restore: [], skipped: [] }
            const paths = [...turn].sort(([, a], [, b]) => Number(b === "A") - Number(a === "A"))

            /** Something we did not plan to remove is in the way of restoring. */
            const blocked = (path: string) => {
                const full = join(cwd, path)
                for (let p = dirname(path); p !== "."; p = dirname(p)) {
                    const parent = join(cwd, p)
                    if (exists(parent) && !lstatSync(parent).isDirectory() && !plan.remove.includes(p)) return true
                }
                if (!exists(full) || !lstatSync(full).isDirectory()) return false
                const inside = readdirSync(full, { recursive: true, withFileTypes: true })
                return inside.some(e => !e.isDirectory()
                    && !plan.remove.includes(join(e.parentPath, e.name).slice(cwd.length + 1)))
            }

            for (const [path, status] of paths) {
                if (later.has(path)) {
                    if (stillChanged.has(path)) plan.skipped.push(path)
                } else if (status === "A") {
                    // It may only look new because the turn stopped ignoring it.
                    if (wasIgnored(path)) plan.skipped.push(path)
                    else if (stillChanged.has(path)) plan.remove.push(path)
                } else if (stillChanged.has(path)) {
                    const replaced = status === "D" && exists(join(cwd, path)) && !lstatSync(join(cwd, path)).isDirectory()
                    if (replaced || blocked(path)) plan.skipped.push(path)
                    else plan.restore.push(path)
                }
            }
            return plan
        },

        async apply(plan) {
            for (const path of plan.remove) {
                rmSync(join(cwd, path), { force: true })
                for (let p = dirname(path); p !== "."; p = dirname(p)) {
                    try { rmdirSync(join(cwd, p)) } catch { break } // not empty
                }
            }
            // In batches, to stay under the command line length limit.
            for (let i = 0; i < plan.restore.length; i += 200) {
                await git("checkout", plan.before, "--", ...plan.restore.slice(i, i + 200))
            }
        },
    }
}
