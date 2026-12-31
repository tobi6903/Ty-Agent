/**
 * Race: several attempts at one task, each in its own copy of the project,
 * judged by the same checks. Only the chosen result touches the project.
 */
import { constants, existsSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { cp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { agentLoop, type AgentTool } from "@ty-agent/agent"
import type { AssistantMessageEvent, Context, Message, Model } from "@ty-agent/ai"
import { MAX_ATTEMPTS, Proof, suspicious, type Check, type Result } from "./proof.js"
import { createSnapshots } from "../session/snapshots.js"
import { createTools, isInside } from "../tools/tools.js"

const APPROACHES = [
    "Make the smallest change that solves the task.",
    "Find the root cause first, and restructure the code if that gives a cleaner solution.",
    "Think about edge cases and invalid input first, and handle them.",
]
export const MAX_RACERS = APPROACHES.length

export interface Attempt {
    id: number
    approach: string
    dir: string
    passed: boolean
    changed: string[]
    lines: number
    /** Changed files that affect what the checks test. */
    risky: string[]
    error?: string
    /** Dollars at API prices. */
    cost: number
}

export interface RaceOptions {
    cwd: string
    task: string
    checks: Check[]
    count: number
    model: Model
    stream(model: any, context: Context, options?: any): AsyncIterable<AssistantMessageEvent>
    run(dir: string, command: string, signal?: AbortSignal): Promise<Result>
    /** Lets attempts run commands of their own, without asking. */
    allowCommands?: boolean
    /** Set to false to run those commands without the sandbox. */
    sandbox?: boolean
    signal?: AbortSignal
    log(line: string): void
}

export async function copyProject(from: string, to: string): Promise<void> {
    await cp(from, to, {
        recursive: true,
        verbatimSymlinks: true,
        mode: constants.COPYFILE_FICLONE, // shares disk blocks where the system can
        // A ".git" *file* points back at the real repository, so it is left out.
        filter: source => !(source.endsWith("/.git") && !lstatSync(source).isDirectory()),
    })
}

/** Passing first, then not touching what is tested, then the smaller change. */
export function rank(attempts: Attempt[]): Attempt[] {
    return [...attempts].sort((a, b) =>
        Number(b.passed) - Number(a.passed)
        || a.risky.length - b.risky.length
        || a.lines - b.lines
        || a.id - b.id)
}

/** Without commands, an attempt can only touch files inside its copy. */
export function racerTools(dir: string, allowCommands: boolean, sandbox: boolean): AgentTool[] {
    return createTools(dir, sandbox)
        .filter(t => t.name !== "bash" || allowCommands)
        .map(t => t.name === "bash" ? t : {
            ...t,
            execute: async (args, signal) => {
                if (typeof args.path === "string" && !isInside(dir, args.path)) {
                    throw new Error("Only files inside the project are available. Use relative paths.")
                }
                return t.execute(args, signal)
            },
        })
}

async function runAttempt(options: RaceOptions, attempt: Attempt): Promise<void> {
    const { model, task, checks, signal, log } = options
    const say = (text: string) => log(`[${attempt.id}] ${text}`)

    await copyProject(options.cwd, attempt.dir)
    const snapshots = createSnapshots(attempt.dir)
    const before = await snapshots.take()
    const proof = new Proof({
        run: (command, s) => options.run(attempt.dir, command, s),
        changed: () => snapshots.changed(before),
    })
    await proof.tool().execute({ checks }, signal)

    const system = `You are Ty, a coding agent. Work in the project directory ${attempt.dir}, using relative paths.
${options.allowCommands ? "" : "You cannot run commands. "}Ty runs the success checks when you stop and sends you any failures.
Approach to take: ${attempt.approach}
Do not edit the checks or the tests to make them pass.`
    const history: Message[] = [{
        role: "user",
        content: `${task}\n\nSuccess checks:\n${checks.map(c => `$ ${c.command}${c.expect ? `  (must print "${c.expect}")` : ""}`).join("\n")}`,
        timestamp: Date.now(),
    }]

    while (true) {
        const added = await agentLoop(history, { model, systemPrompt: system, tools: racerTools(attempt.dir, !!options.allowCommands, options.sandbox !== false), signal, maxTurns: 30 }, options.stream,
            event => {
                if (event.type === "tool_start") say(`${event.toolCall.name} ${String(event.toolCall.arguments.path ?? event.toolCall.arguments.command ?? "").split("\n")[0]!.slice(0, 80)}`)
                if (event.type === "error") attempt.error = event.error
            })
        history.push(...added)
        for (const m of added) if (m.role === "assistant") attempt.cost += m.usage.cost.total

        // Measured before the checks run, so that what they create is not counted.
        const after = await snapshots.take()
        attempt.changed = await snapshots.changed(before)
        attempt.lines = await snapshots.lines(before.tree, after.tree)
        attempt.risky = suspicious(attempt.changed, checks)
        if (attempt.error || signal?.aborted) return

        const failure = await proof.verify(signal)
        attempt.passed = !failure
        say(failure ? "checks fail" : "checks pass")
        if (!failure || proof.attempts >= MAX_ATTEMPTS) return
        history.push({ role: "user", content: failure, timestamp: Date.now() })
    }
}

/** Runs the attempts side by side. Call `cleanup` when done with the copies. */
export async function race(options: RaceOptions) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ty-race-")))
    const attempts: Attempt[] = APPROACHES.slice(0, options.count).map((approach, i) => ({
        id: i + 1, approach, dir: join(root, String(i + 1)), passed: false, changed: [], lines: 0, risky: [], cost: 0,
    }))
    await Promise.all(attempts.map(attempt => runAttempt(options, attempt).catch(error => {
        attempt.passed = false
        attempt.error = (error as Error).message
    })))
    return {
        attempts: rank(attempts),
        async cleanup() {
            for (const a of attempts) createSnapshots(a.dir).discard()
            await rm(root, { recursive: true, force: true })
        },
    }
}

/**
 * Brings an attempt's changes into the project. `taken` lists files the project
 * changed since the race began, which are left alone.
 */
export async function applyAttempt(cwd: string, attempt: Attempt, taken: string[]): Promise<string[]> {
    const skipped: string[] = []
    // Removals first, so that a file can turn into a folder and back.
    const gone = attempt.changed.filter(p => !existsOrLink(join(attempt.dir, p)))
    const present = attempt.changed.filter(p => !gone.includes(p))
    for (const path of gone) {
        if (taken.includes(path)) skipped.push(path)
        else rmSync(join(cwd, path), { force: true })
    }
    for (const path of present) {
        const target = join(cwd, path)
        if (taken.includes(path) || !isInside(cwd, dirname(path))) {
            skipped.push(path)
            continue
        }
        await mkdir(dirname(target), { recursive: true })
        await cp(join(attempt.dir, path), target, { force: true, verbatimSymlinks: true })
    }
    return skipped
}

function existsOrLink(path: string): boolean {
    if (existsSync(path)) return true
    try { lstatSync(path); return true } catch { return false }
}
