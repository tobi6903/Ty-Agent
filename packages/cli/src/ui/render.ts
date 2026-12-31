/** Turns messages, tool calls and agent events into what you see. */
import { stripVTControlCharacters } from "node:util"
import type { AgentEvent, AgentToolCall } from "@ty-agent/agent"
import type { Message } from "@ty-agent/ai"
import { describeChecks } from "../proof/proof.js"
import { SUMMARY } from "../session/compact.js"
import { accent, cyan, dim, markdown, red, spinner } from "./theme.js"

export const spin = spinner()

/** Makes model-chosen text safe to show: no escape codes or hidden line rewrites. */
export const clean = (s: string) => stripVTControlCharacters(s).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")

export function describe(call: AgentToolCall): string {
    const { path, command, content } = call.arguments
    if (call.name === "search") return `search: ${call.arguments.pattern}`
    if (call.name === "contract" && call.arguments.replace === true) return `contract (REPLACES the earlier checks):\n${describeChecks(call.arguments)}`
    if (call.name === "contract") return `contract:\n${describeChecks(call.arguments)}`
    if (call.name.startsWith("mcp__")) return `${call.name.slice(5).replace("__", " → ")}: ${JSON.stringify(call.arguments).slice(0, 100)}`
    if (call.name === "bash") return `bash: ${command}`
    if (call.name === "write") return `write: ${path} (${String(content ?? "").length} characters)`
    return `${call.name}: ${path}`
}

export const PREVIEW = 20

export function preview(value: string): string {
    const lines = value.split("\n")
    return lines.length <= PREVIEW ? value : `${lines.slice(0, PREVIEW).join("\n")}\n… ${lines.length - PREVIEW} more lines`
}

const reply = markdown(text => {
    spin.stop()
    process.stdout.write(text)
})

const ICONS: Record<string, string> = { read: "◇", search: "⌕", write: "✎", edit: "✎", bash: "❯", contract: "☑" }

function toolLine(name: string, text: string) {
    return `${cyan(ICONS[name] ?? (name.startsWith("mcp__") ? "⚙" : "•"))} ${dim(clean(text).split("\n")[0]!.slice(0, 120))}`
}

export function show(event: AgentEvent) {
    if (event.type === "turn_start") spin.start()
    else if (event.type === "message_update" && event.event.type === "text_delta") {
        reply.push(clean(event.event.delta))
    } else if (event.type === "turn_end") {
        spin.stop()
        reply.end()
    } else if (event.type === "tool_start") {
        console.log(toolLine(event.toolCall.name, describe(event.toolCall)))
    } else if (event.type === "tool_end" && event.toolCall.name === "contract" && !event.result.isError) {
        console.log(dim(clean(event.result.content.split("\n").slice(1, -1).join("\n"))))
    } else if (event.type === "tool_end" && event.result.isError) {
        console.log(red(`  ✗ ${clean(event.result.content).trim().split("\n").pop()?.slice(0, 120)}`))
    } else if (event.type === "error") {
        spin.stop()
        reply.end()
        console.log(`\n${red(`✗ ${clean(event.error)}`)}`)
    }
}

/** Closes off a reply that was cut short. */
export function endOutput() {
    spin.stop()
    reply.end()
}

/** What these replies cost, at API prices. */
export function spent(replies: Message[]): string | undefined {
    const usage = replies.flatMap(m => m.role === "assistant" ? [m.usage] : [])
    if (usage.length === 0) return
    const input = usage.reduce((n, u) => n + u.input + u.cacheRead + u.cacheWrite, 0)
    const cached = usage.reduce((n, u) => n + u.cacheRead, 0)
    const output = usage.reduce((n, u) => n + u.output, 0)
    const cost = usage.reduce((n, u) => n + u.cost.total, 0)
    return `${input.toLocaleString("en-US")} tokens in (${input ? Math.round(100 * cached / input) : 0}% from cache), ${output.toLocaleString("en-US")} out · about $${cost.toFixed(4)} at API prices`
}

export function replay(messages: Message[]) {
    for (const m of messages) {
        if (m.role === "user" && typeof m.content === "string") {
            const shown = m.content.split("\n\n<file path=")[0]!
            console.log(m.content.startsWith(SUMMARY) ? dim("(earlier conversation was summarized)") : `\n${accent("›")} ${clean(shown)}`)
        }
        if (m.role !== "assistant") continue
        for (const c of m.content) {
            if (c.type === "text" && c.text) {
                reply.push(clean(c.text))
                reply.end()
            }
            if (c.type === "toolCall") console.log(toolLine(c.name, describe(c)))
        }
    }
}
