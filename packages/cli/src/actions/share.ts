/** !command, /copy, /export, /session and /sessions. */
import { spawnSync } from "node:child_process"
import { writeFileSync } from "node:fs"
import { resolve } from "node:path"
import type { Message } from "@ty-agent/ai"
import { contextSize } from "../session/compact.js"
import type { Session } from "../session/session.js"
import { runCommand } from "../tools/tools.js"
import { clean, describe, spent } from "../ui/render.js"
import { app, cwd } from "../app/state.js"

/** "!command" is your own command: run as you, outside the sandbox. */
export async function shell(session: Session, input: string) {
    const quiet = input.startsWith("!!")
    const command = input.slice(quiet ? 2 : 1).trim()
    if (!command) return
    const controller = app.running = new AbortController()
    let output: string
    try {
        output = await runCommand(command, cwd, 600_000, controller.signal, false)
    } catch (error) {
        output = (error as Error).message
    } finally {
        app.running = null
    }
    console.log(clean(output.trimEnd()))
    if (!quiet) session.add({ role: "user", content: `I ran this command myself:\n$ ${command}\n${output}`, timestamp: Date.now() })
}

function lastReply(messages: Message[]): string {
    for (const m of [...messages].reverse()) {
        if (m.role !== "assistant") continue
        const text = m.content.map(c => c.type === "text" ? c.text : "").join("").trim()
        if (text) return text
    }
    return ""
}

export function copyReply(session: Session) {
    const text = lastReply(session.messages)
    if (!text) return console.log("No reply to copy yet.")
    const tool = process.platform === "darwin" ? ["pbcopy"] : ["xclip", "-selection", "clipboard"]
    const result = spawnSync(tool[0]!, tool.slice(1), { input: text })
    console.log(result.status === 0 ? "Copied the last reply." : `Could not copy: ${tool[0]} is not available.`)
}

export function exportChat(session: Session, path: string) {
    if (session.messages.length === 0) return console.log("Nothing to export yet.")
    const parts = session.messages.map(m => {
        if (m.role === "user") return `## You\n\n${typeof m.content === "string" ? m.content : "[images]"}`
        if (m.role === "toolResult") return `> ${m.toolName} ${m.isError ? "failed" : "done"}`
        return m.content.map(c => c.type === "text" ? `## Ty\n\n${c.text}` : c.type === "toolCall" ? `> ran ${describe(c)}` : "").filter(Boolean).join("\n\n")
    })
    const file = resolve(cwd, path || `ty-chat-${session.id}.md`)
    // "wx" refuses to replace a file that is already there.
    writeFileSync(file, `# ${session.name ?? "Ty chat"}\n\n${parts.filter(Boolean).join("\n\n")}\n`, { flag: "wx", mode: 0o600 })
    console.log(`Saved to ${file}`)
}

export function details(session: Session) {
    console.log([
        `name      ${clean(session.name ?? "(none)")}`,
        `id        ${session.id}`,
        `file      ${session.file}`,
        `model     ${app.model.id}`,
        `messages  ${session.messages.length}`,
        `context   about ${contextSize(session.messages).toLocaleString("en-US")} of ${app.model.contextWindow.toLocaleString("en-US")} tokens`,
        spent(session.messages) ?? "",
    ].join("\n"))
}

/** Session ids begin with their UTC start time; shown here in local time. */
export function startedAt(id: string): string {
    const [date, time] = [id.slice(0, 10), id.slice(11, 19).replaceAll("-", ":")]
    const started = new Date(`${date}T${time}Z`)
    return Number.isNaN(started.getTime()) ? ""
        : started.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
}
