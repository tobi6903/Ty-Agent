/**
 * Measures how well a model does in Ty: each task runs in an empty temporary
 * folder, without asking for approval, and is then checked by a hidden script.
 *
 *   npm run eval -- [--model <id>] [--repeat <n>] [--proof | --compare] [task names…]
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { agentLoop } from "@ty-agent/agent"
import { getModel, streamModel, type AssistantMessageEvent, type Context, type Message, type Model } from "@ty-agent/ai"
import { Guard } from "../proof/guard.js"
import { MAX_ATTEMPTS, Proof, type Verdict } from "../proof/proof.js"
import { basePrompt, PROOF_PROMPT } from "../prompt.js"
import { TASKS, type EvalTask } from "./tasks.js"
import { racerTools } from "../proof/race.js"
import { sandboxAvailable } from "../tools/sandbox.js"
import { createSnapshots } from "../session/snapshots.js"
import { recorder, type RunRecord } from "../session/telemetry.js"
import { runCommand } from "../tools/tools.js"

const TIME_LIMIT = 300_000

export interface EvalResult {
    passed: boolean
    why?: string
    /** The run never finished for reasons of the service, so it says nothing about the model. */
    errored: boolean
    /** What proof of done reported, when it was on. */
    verdict?: Verdict
    record: RunRecord
}

export interface EvalOptions {
    stream?: (model: any, context: Context, options?: any) => AsyncIterable<AssistantMessageEvent>
    /** Use proof of done, accepting every contract. */
    proof?: boolean
    signal?: AbortSignal
}

export async function runTask(task: EvalTask, model: Model, options: EvalOptions = {}): Promise<EvalResult> {
    // Checks the model writes run unattended, so they need the sandbox too.
    if (options.proof && !sandboxAvailable) throw new Error("Proof of done can only be evaluated with the sandbox")
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ty-eval-")))
    const put = (path: string, content: string) => {
        mkdirSync(dirname(join(dir, path)), { recursive: true })
        writeFileSync(join(dir, path), content)
    }
    const run = (command: string, signal?: AbortSignal) => runCommand(command, dir, 20_000, signal)
    const snapshots = createSnapshots(dir)
    const record = recorder(model.id)
    let why: string | undefined
    let errored = false
    let verdict: Verdict | undefined
    try {
        for (const [path, content] of Object.entries(task.files)) put(path, content)
        const limit = AbortSignal.timeout(TIME_LIMIT)
        const signal = options.signal ? AbortSignal.any([options.signal, limit]) : limit

        const before = options.proof ? await snapshots.take() : undefined
        const proof = before && new Proof({
            run: (command, s) => run(`set -o pipefail\n${command}`, s).then(
                output => ({ passed: true, output }), error => ({ passed: false, output: (error as Error).message })),
            changed: () => snapshots.changed(before),
        })
        const guard = new Guard()
        // Commands run unattended, so only inside the sandbox.
        const tools = racerTools(dir, sandboxAvailable, true)
        const system = `${basePrompt(dir)}${proof ? `\n\n${PROOF_PROMPT}` : ""}\nNo one can answer questions, so finish the task yourself.`
        const history: Message[] = [{ role: "user", content: task.prompt, timestamp: Date.now() }]

        while (true) {
            history.push(...await agentLoop(history,
                {
                    model,
                    systemPrompt: system,
                    tools: proof ? [...tools, proof.tool()] : tools,
                    approve: async call => guard.blocks(call) ?? proof?.blocks(call) ?? true,
                    signal,
                    maxTurns: 25,
                },
                options.stream ?? streamModel,
                event => {
                    if (event.type === "message") record.message(event.message)
                    if (event.type === "tool_end") {
                        guard.finished(event.toolCall, event.result.isError)
                        record.tool(event.toolCall.name, event.result.isError)
                        if (!event.result.isError) proof?.note(event.toolCall)
                    }
                    if (event.type === "error") {
                        why = event.error
                        // Running out of turns or time is the model's doing; anything else is not.
                        errored = !signal.aborted && !event.error.startsWith("Stopped after")
                    }
                },
            ))
            if (why || !proof?.hasContract) break
            const failure = await proof.verify(signal)
            if (!failure || proof.attempts >= MAX_ATTEMPTS) break
            history.push({ role: "user", content: failure, timestamp: Date.now() })
        }
        verdict = (await proof?.report(why))?.verdict

        put(".ty-check.cjs", task.check)
        let passed = true
        try {
            await runCommand("node .ty-check.cjs", dir, 20_000, options.signal)
        } catch (error) {
            const message = (error as Error).message
            passed = false
            // The line of the check that failed says more than the error's first line.
            const line = Number(message.match(/\.ty-check\.cjs:(\d+):\d+/)?.[1])
            why ??= task.check.split("\n")[line - 1]?.trim() ?? message.match(/^\w*Error.*$/m)?.[0] ?? "the check failed"
        }
        return { passed, why, errored, verdict, record: record.end(passed ? "eval-pass" : "eval-fail", false) }
    } finally {
        snapshots.discard()
        rmSync(dir, { recursive: true, force: true })
    }
}

/** Totals for one way of running. Errored runs are left out of the pass rate. */
export function summarize(name: string, results: EvalResult[]): string {
    const counted = results.filter(r => !r.errored)
    const mean = (pick: (r: RunRecord) => number) => counted.reduce((n, r) => n + pick(r.record), 0) / (counted.length || 1)
    let line = `${name.padEnd(10)} ${counted.filter(r => r.passed).length}/${counted.length} passed · `
        + `$${mean(r => r.cost).toFixed(4)} and ${Math.round(mean(r => r.ms) / 1000)}s per task`
    if (results.length > counted.length) line += ` · ${results.length - counted.length} errored, not counted`
    const proven = counted.filter(r => r.verdict === "proven")
    if (counted.some(r => r.verdict)) {
        line += `\n${"".padEnd(10)} said "proven" ${proven.length} times, wrongly ${proven.filter(r => !r.passed).length}`
    }
    return line
}

async function main() {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: {
            model: { type: "string", default: "claude-haiku-4-5-20251001" },
            repeat: { type: "string", default: "1" },
            proof: { type: "boolean" },
            compare: { type: "boolean" },
        },
    })
    const model = getModel(values.model!)
    const repeat = Math.max(1, Number(values.repeat) || 1)
    const tasks = TASKS.filter(t => positionals.length === 0 || positionals.includes(t.name))
    if (tasks.length === 0) throw new Error(`No such task. Tasks: ${TASKS.map(t => t.name).join(", ")}`)
    if (!sandboxAvailable) console.log("No sandbox here, so the model gets no bash tool.")

    const arms = values.compare ? [false, true] : [!!values.proof]
    const name = (proof: boolean) => proof ? "proof" : "plain"
    console.log(`${model.name} · ${tasks.length} task(s) × ${repeat} × ${arms.map(name).join(" and ")}\n`)
    const results: { proof: boolean; result: EvalResult }[] = []
    for (const task of tasks) {
        for (let i = 0; i < repeat; i++) {
            // Both ways side by side, so that neither gets a better moment of the service.
            for (const proof of arms) {
                const result = await runTask(task, model, { proof })
                results.push({ proof, result })
                console.log(`${result.errored ? "!" : result.passed ? "✓" : "✗"} ${task.name.padEnd(22)} ${name(proof)}  ${String(result.record.replies).padStart(2)} steps  `
                    + `${Math.round(result.record.ms / 1000)}s  $${result.record.cost.toFixed(4)}  ${result.verdict ?? ""}${result.why ? `  ${result.why.slice(0, 100)}` : ""}`)
            }
        }
    }
    console.log("")
    for (const proof of arms) console.log(summarize(name(proof), results.filter(r => r.proof === proof).map(r => r.result)))
    console.log(`\n$${results.reduce((n, r) => n + r.result.record.cost, 0).toFixed(4)} in all, at API prices`)
    process.exitCode = results.every(r => r.result.passed) ? 0 : 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
    await main().catch(error => {
        console.error((error as Error).message)
        process.exitCode = 1
    })
}
