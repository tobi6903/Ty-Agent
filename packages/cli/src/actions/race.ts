/** /race: several attempts in copies of the project, and you pick one. */
import { agentLoop } from "@ty-agent/agent"
import { streamModel } from "@ty-agent/ai"
import { describeChecks, formatReport, Proof } from "../proof/proof.js"
import { applyAttempt, MAX_RACERS, race } from "../proof/race.js"
import type { Session } from "../session/session.js"
import { clean, show } from "../ui/render.js"
import { dim } from "../ui/theme.js"
import { approve } from "../app/approve.js"
import { check } from "../app/run.js"
import { app, cwd, sandbox, snapshot, snapshots, tools, values } from "../app/state.js"
import { ask, discardTyped } from "../app/terminal.js"

const PLAN_PROMPT = `You are preparing a task that other agents will carry out in copies of the project.
Do not solve it. Look at the project with read, then call the contract tool once with checks that show the task is done.
Checks must fail now, test behaviour, and use relative paths only. Then reply with one short sentence.`

export async function raceCommand(session: Session, argument: string) {
    const match = argument.match(/^(?:(\d+)\s+)?([\s\S]+)$/)
    if (!match) return console.log(`Usage: /race [2-${MAX_RACERS}] <task>`)
    const count = Math.min(Math.max(Number(match[1] ?? MAX_RACERS), 2), MAX_RACERS)
    const task = match[2]!.trim()

    const before = await snapshot()
    if (!before) return console.log("A race needs file snapshots, so it cannot run here.")

    const controller = app.running = new AbortController()
    const { signal } = controller
    const changedNow = () => snapshots.changed(before)
    const proof = new Proof({ run: check, changed: changedNow })
    let copies: Awaited<ReturnType<typeof race>> | undefined

    try {
        console.log(dim(`Agreeing on checks. ${count} attempts will then run in copies of the project.`))
        console.log(dim(values.yolo
            ? "--yolo: attempts may run any command without asking. A copy is not a sandbox."
            : "Attempts can edit their copy but not run commands. Ty runs your accepted checks, which execute their code."))
        await agentLoop(
            [{ role: "user", content: task, timestamp: Date.now() }],
            {
                model: app.model, signal, maxTurns: 12,
                systemPrompt: `${PLAN_PROMPT}\nThe project directory is ${cwd}.`,
                tools: [...tools.filter(t => t.name === "read" || t.name === "search"), proof.tool()],
                approve: async call => {
                    if (call.name === "contract" && describeChecks(call.arguments).includes(cwd)) {
                        return "Use relative paths: the checks also run in copies of the project."
                    }
                    return approve(call, proof)
                },
            },
            (m, context, options) => streamModel(m, context, options),
            show,
        )
        if (signal.aborted || !proof.hasContract) return console.log("No race: no checks were agreed.")
        if (proof.checks.every(c => c.before.passed)) console.log("Note: every check already passes, so they cannot tell the attempts apart well.")

        const checks = proof.checks.map(({ command, expect }) => ({ command, expect }))
        copies = await race({
            cwd, task, checks, count, model: app.model, signal,
            stream: (m, context, options) => streamModel(m, context, options),
            run: (dir, command, s) => check(command, s, dir),
            allowCommands: values.yolo,
            sandbox,
            log: line => console.log(dim(clean(line))),
        })
        if (signal.aborted) return console.log("Race stopped. Your project was not changed.")

        console.log("")
        for (const a of copies.attempts) {
            const result = a.error ? `error: ${a.error.slice(0, 80)}` : a.passed ? "✓ pass" : "✗ fail"
            console.log(clean(`  ${a.id}  ${result}  ${a.changed.length} file(s), ${a.lines} line(s)  ${a.changed.slice(0, 5).join(", ")}`))
            if (a.risky.length) console.log(clean(`     ⚠ changes what is tested: ${a.risky.join(", ")}`))
        }

        const total = copies.attempts.reduce((n, a) => n + a.cost, 0)
        console.log(dim(`  attempts cost about $${total.toFixed(4)} at API prices`))

        const winners = copies.attempts.filter(a => a.passed && a.changed.length > 0)
        if (winners.length === 0) return console.log("\nNo attempt passed with a change. Your project was not changed.")
        const best = winners[0]!
        app.running = null // at this prompt Ctrl+C leaves, as usual
        if (process.stdin.isTTY) discardTyped()
        const others = winners.length > 1 ? ", another passing number," : ""
        const answer = (await ask(`\nApply attempt ${best.id}? [y]es${others} / [n]o: `))?.trim().toLowerCase()
        const chosen = answer === "y" ? best : winners.find(a => String(a.id) === answer)
        if (!chosen) return console.log("Nothing applied.")
        app.running = controller

        session.beginTurn(before)
        session.add({ role: "user", content: task, timestamp: Date.now() })
        const skipped = await applyAttempt(cwd, chosen, await changedNow())
        if (skipped.length) console.log(clean(`Left alone, changed since the race began: ${skipped.join(", ")}`))

        console.log(dim("checking your project…"))
        await proof.verify(signal)
        const report = await proof.report(signal.aborted ? "Interrupted while checking." : undefined)
        session.add({
            role: "assistant", api: app.model.api, provider: app.model.provider, model: app.model.id,
            content: [{ type: "text", text: `Raced ${count} attempts and applied number ${chosen.id}. Files changed: ${chosen.changed.join(", ")}. Check result: ${report?.verdict}.` }],
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: "stop", timestamp: Date.now(),
        })
        if (report) {
            session.addReport(report)
            console.log(`\n${clean(formatReport(report))}`)
            console.log(dim("/evidence for check output · /undo to revert"))
        }
        const after = await snapshot()
        if (after) session.endTurn(after.tree)
    } finally {
        app.running = null
        await copies?.cleanup()
    }
}
