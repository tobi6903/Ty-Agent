/** One request from you, from your words to the finished work. */
import { agentLoop } from "@ty-agent/agent"
import { streamModel, type Message } from "@ty-agent/ai"
import { attachFiles, skillList } from "../extensions/commands.js"
import { loadInstructions } from "../extensions/instructions.js"
import { Guard } from "../proof/guard.js"
import { formatReport, MAX_ATTEMPTS, Proof } from "../proof/proof.js"
import { compactLimit, contextSize, summarize } from "../session/compact.js"
import type { Session } from "../session/session.js"
import { recorder } from "../session/telemetry.js"
import { runCommand } from "../tools/tools.js"
import { basePrompt, PROOF_PROMPT } from "../prompt.js"
import { clean, endOutput, show, spent } from "../ui/render.js"
import { dim, yellow } from "../ui/theme.js"
import { approve } from "./approve.js"
import { app, cwd, sandbox, snapshot, snapshots, tools, values } from "./state.js"
import { skills } from "./terminal.js"

export const instructions = loadInstructions(cwd)

const systemPrompt = [basePrompt(cwd), instructions.text, skillList(skills)].filter(Boolean).join("\n\n")

export async function check(command: string, signal?: AbortSignal, dir = cwd) {
    try {
        return { passed: true, output: await runCommand(`set -o pipefail\n${command}`, dir, 300_000, signal, sandbox) }
    } catch (error) {
        return { passed: false, output: (error as Error).message }
    }
}

/** Summarizes the chat. A failure leaves it as it was. */
export async function compact(session: Session, signal?: AbortSignal): Promise<Message | undefined> {
    console.log(dim("summarizing the conversation to make room…"))
    try {
        const { message, reply } = await summarize(session.messages, app.model,
            (m, context, options) => streamModel(m, context, options), signal)
        session.compact(message)
        return reply
    } catch (error) {
        console.log(dim(`(could not summarize: ${clean((error as Error).message)})`))
    }
}

export async function run(session: Session, input: string): Promise<boolean> {
    const record = recorder(app.model.id)
    let outcome = "error"
    const replies: Message[] = []
    const guard = new Guard()
    const limit = Number(values["compact-at"]) || compactLimit(app.model)
    /** Set once a summary fails, so that it is not tried on every step. */
    let compactFailed = false
    const before = await snapshot()
    session.beginTurn(before)
    const user = (content: string) => session.add({ role: "user", content, timestamp: Date.now() })
    user(input)

    const controller = app.running = new AbortController()
    const { signal } = controller
    const proof = !app.proofOn ? undefined : new Proof({
        run: check,
        changed: async () => before && snapshots.changed(before).catch(() => undefined),
    })
    /** Why the work could not be checked, if it could not. */
    let note: string | undefined

    try {
        while (true) {
            await agentLoop(
                session.messages.slice(),
                {
                    model: app.model,
                    systemPrompt: proof ? `${systemPrompt}\n\n${PROOF_PROMPT}` : systemPrompt,
                    tools: proof ? [...tools, proof.tool()] : tools,
                    approve: call => approve(call, proof, guard),
                    prepare: async messages => {
                        if (compactFailed || messages.length < 3 || contextSize(messages) < limit) return
                        const reply = await compact(session, signal)
                        if (!reply) return void (compactFailed = true)
                        replies.push(reply)
                        return session.messages.slice()
                    },
                    signal,
                },
                (m, context, options) => streamModel(m, context, options),
                event => {
                    if (event.type === "message") {
                        record.message(event.message)
                        replies.push(event.message)
                        return session.add(event.message)
                    }
                    if (event.type === "tool_end") {
                        guard.finished(event.toolCall, event.result.isError)
                        record.tool(event.toolCall.name, event.result.isError)
                    }
                    if (event.type === "tool_end" && !event.result.isError) proof?.note(event.toolCall)
                    if (event.type === "error") note = "The run stopped before it finished."
                    show(event)
                },
            )
            if (signal.aborted) note = "Interrupted."
            if (note || !proof?.hasContract) break

            console.log(dim("\nchecking…"))
            const failure = await proof.verify(signal)
            if (signal.aborted) note = "Interrupted while checking."
            if (note || !failure || proof.attempts >= MAX_ATTEMPTS) break
            console.log(dim("Checks failed. Sending the output back to Ty."))
            user(failure)
        }
        const report = await proof?.report(note)
        if (report) {
            session.addReport(report)
            console.log(`\n${clean(formatReport(report))}`)
            console.log(dim("/evidence for check output · /undo to revert"))
        }
        outcome = signal.aborted ? "interrupted" : report?.verdict ?? (note ? "error" : "ok")
        const cost = spent(replies)
        if (cost) console.log(dim(cost))
    } finally {
        endOutput()
        app.running = null
        record.end(outcome, !values["no-telemetry"])
        const after = before && await snapshot()
        if (after) session.endTurn(after.tree)
    }
    return outcome === "ok" || outcome === "proven" || outcome === "weak"
}

/** A request from the user, with any @files added. */
export async function send(session: Session, input: string) {
    const { text, attached, skipped } = attachFiles(cwd, input)
    if (attached.length) console.log(dim(`attached ${attached.join(", ")}`))
    if (skipped.length) console.log(yellow(`not attached (outside the project, or not text): ${skipped.join(", ")}`))
    await run(session, text)
}
