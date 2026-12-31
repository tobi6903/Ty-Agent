import { spawn } from "node:child_process"
import { existsSync, realpathSync } from "node:fs"
import { lstat, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { Script } from "node:vm"
import type { AgentTool, AgentToolCall } from "@ty-agent/agent"
import { profile, sandboxAvailable } from "./sandbox.js"

const MAX_OUTPUT = 30_000
const MAX_LINES = 2_000

function text(args: Record<string, any>, key: string): string {
    if (typeof args[key] !== "string") throw new Error(`"${key}" must be a string`)
    return args[key]
}

/** Follows symlinks, including for files that do not exist yet. */
function realPath(path: string): string {
    if (existsSync(path)) return realpathSync(path)
    const parent = dirname(path)
    return parent === path ? path : resolve(realPath(parent), relative(parent, path))
}

export function isInside(root: string, path: string): boolean {
    const rel = relative(realPath(root), realPath(resolve(root, path)))
    return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel)
}

const DESTRUCTIVE = /(^|[\s;&|(`])(rm|rmdir|sudo|dd|mkfs|shred|truncate)\s|\bgit\s+(push|reset\s+--hard|clean|checkout\s+--)|\s-delete\b|\b(curl|wget)\b[^\n]*\|\s*(ba|z)?sh\b/

/** A warning aid for the person approving. It cannot catch everything. */
export function isDestructive(command: string): boolean {
    return DESTRUCTIVE.test(command)
}

/** Reading inside the project is free; anything else asks the user first. */
export function needsApproval(cwd: string, call: AgentToolCall): boolean {
    if (call.name !== "read" && call.name !== "search") return true
    return typeof call.arguments.path === "string" && !isInside(cwd, call.arguments.path)
}

export function runCommand(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal, sandbox = true): Promise<string> {
    return new Promise((done, fail) => {
        const env = { ...process.env }
        delete env.ANTHROPIC_API_KEY
        delete env.ANTHROPIC_AUTH_TOKEN
        delete env.GEMINI_API_KEY
        delete env.GOOGLE_API_KEY
        delete env.GROQ_API_KEY

        // Its own process group, so that stopping it also stops its children.
        const shell = ["bash", "-c", command]
        const [program, ...args] = sandbox && sandboxAvailable
            ? ["/usr/bin/sandbox-exec", "-p", profile(cwd), ...shell]
            : shell
        const child = spawn(program!, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] })

        let output = ""
        let dropped = false
        let stopped = ""
        const collect = (chunk: string) => {
            output += chunk
            if (output.length > MAX_OUTPUT) {
                output = output.slice(-MAX_OUTPUT)
                dropped = true
            }
        }
        child.stdout.setEncoding("utf-8").on("data", collect)
        child.stderr.setEncoding("utf-8").on("data", collect)

        const kill = (reason: string) => {
            stopped = reason
            try { process.kill(-child.pid!, "SIGKILL") } catch { /* already gone */ }
        }
        const timer = setTimeout(() => kill(`Timed out after ${timeoutMs / 1000}s`), timeoutMs)
        const onAbort = () => kill("Interrupted")
        signal?.addEventListener("abort", onAbort, { once: true })
        if (signal?.aborted) onAbort()

        // A background process can keep the pipes open after the command exits.
        child.on("exit", () => setTimeout(() => {
            child.stdout.destroy()
            child.stderr.destroy()
        }, 200).unref())

        const cleanup = () => {
            clearTimeout(timer)
            signal?.removeEventListener("abort", onAbort)
        }
        child.on("error", error => { cleanup(); fail(error) })
        child.on("close", code => {
            cleanup()
            const body = (dropped ? "[earlier output cut]\n" : "") + output
            if (stopped) fail(new Error(`${body}\n${stopped}`))
            else if (code !== 0) fail(new Error(`${body}\nExit code ${code}`))
            else done(body || "(no output)")
        })
    })
}

const SKIPPED = new Set([".git", "node_modules", "dist", ".venv", "venv", "__pycache__"])

/** Time allowed for matching in one search, across all files. */
const MATCH_BUDGET = 2_000
// Run through vm, because that can stop a pattern that backtracks without end.
const matching = new Script("lines.flatMap((line, i) => pattern.test(line) ? [i] : [])")

/** Lines matching a pattern. Links are not followed, so it stays inside the folder. */
async function search(root: string, start: string, pattern: RegExp, signal?: AbortSignal): Promise<string> {
    const found: string[] = []
    let left = MATCH_BUDGET
    const match = (lines: string[]): number[] => {
        const began = performance.now()
        try {
            if (left < 1) throw new Error("out of time")
            return matching.runInNewContext({ lines, pattern }, { timeout: Math.ceil(left) })
        } catch {
            throw new Error("The search took too long. Use a simpler pattern (no nested repeats such as (a+)+) or a narrower path.")
        } finally {
            left -= performance.now() - began
        }
    }
    const visit = async (path: string): Promise<void> => {
        if (found.length >= 200) return
        signal?.throwIfAborted()
        const info = await lstat(path)
        if (info.isDirectory()) {
            for (const name of (await readdir(path)).sort()) {
                if (!SKIPPED.has(name)) await visit(join(path, name))
            }
        } else if (info.isFile() && info.size < 1_000_000) {
            const content = await readFile(path, "utf-8")
            if (content.includes("\0")) return
            const lines = content.split("\n")
            for (const i of match(lines).slice(0, 200 - found.length)) {
                found.push(`${relative(root, path)}:${i + 1}: ${lines[i]!.trim().slice(0, 200)}`)
            }
        }
    }
    await visit(start)
    return found.join("\n") || "(no matches)"
}

export function createTools(cwd: string, sandbox = true): AgentTool[] {
    const at = (args: Record<string, any>) => resolve(cwd, text(args, "path"))

    return [
        {
            name: "read",
            description: "Read a text file, or list a directory. Use offset and limit for large files.",
            parameters: {
                properties: {
                    path: { type: "string", description: "File path, relative to the project directory" },
                    offset: { type: "number", description: "First line to read, starting at 1" },
                    limit: { type: "number", description: "Number of lines" },
                },
                required: ["path"],
            },
            async execute(args) {
                const path = at(args)
                if ((await stat(path)).isDirectory()) {
                    const entries = await readdir(path, { withFileTypes: true })
                    return entries.map(e => e.isDirectory() ? `${e.name}/` : e.name).sort().join("\n") || "(empty)"
                }
                const content = await readFile(path, "utf-8")
                if (content.includes("\0")) throw new Error("This is a binary file")
                const lines = content.split("\n")
                const start = Math.max(1, Number(args.offset) || 1) - 1
                const count = Math.min(Number(args.limit) || MAX_LINES, MAX_LINES)
                let out = lines.slice(start, start + count).join("\n")
                if (out.length > MAX_OUTPUT) out = out.slice(0, MAX_OUTPUT) + "\n[cut: use offset and limit]"
                const left = lines.length - start - count
                return left > 0 ? `${out}\n[${left} more lines]` : out
            },
        },
        {
            name: "search",
            description: "Find lines matching a regular expression in the project's files. Prefer this to grep in bash.",
            parameters: {
                properties: {
                    pattern: { type: "string", description: "JavaScript regular expression" },
                    path: { type: "string", description: "File or folder to search, the whole project by default" },
                },
                required: ["pattern"],
            },
            async execute(args, signal) {
                const start = resolve(cwd, typeof args.path === "string" ? args.path : ".")
                return search(cwd, start, new RegExp(text(args, "pattern")), signal)
            },
        },
        {
            name: "write",
            description: "Create a file or replace its whole content.",
            executionMode: "sequential",
            parameters: {
                properties: { path: { type: "string" }, content: { type: "string" } },
                required: ["path", "content"],
            },
            async execute(args) {
                const path = at(args)
                const content = text(args, "content")
                await mkdir(dirname(path), { recursive: true })
                await writeFile(path, content)
                return `Wrote ${content.length} characters to ${args.path}`
            },
        },
        {
            name: "edit",
            description: "Replace one exact piece of text in a file. old_text must occur exactly once.",
            executionMode: "sequential",
            parameters: {
                properties: {
                    path: { type: "string" },
                    old_text: { type: "string" },
                    new_text: { type: "string" },
                },
                required: ["path", "old_text", "new_text"],
            },
            async execute(args) {
                const path = at(args)
                const oldText = text(args, "old_text")
                const newText = text(args, "new_text")
                if (!oldText) throw new Error("old_text must not be empty")
                const parts = (await readFile(path, "utf-8")).split(oldText)
                if (parts.length === 1) throw new Error("old_text was not found in the file")
                if (parts.length > 2) throw new Error(`old_text occurs ${parts.length - 1} times; include more context`)
                await writeFile(path, parts.join(newText))
                return `Edited ${args.path}`
            },
        },
        {
            name: "bash",
            description: "Run a shell command in the project directory and return its output.",
            executionMode: "sequential",
            parameters: {
                properties: {
                    command: { type: "string" },
                    timeout: { type: "number", description: "Seconds, 120 by default" },
                },
                required: ["command"],
            },
            async execute(args, signal) {
                const seconds = Math.min(Number(args.timeout) || 120, 600)
                return runCommand(text(args, "command"), cwd, seconds * 1000, signal, sandbox)
            },
        },
    ]
}
