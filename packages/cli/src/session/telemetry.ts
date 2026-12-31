/**
 * Usage numbers, kept on this machine only. Nothing is sent anywhere, and no
 * prompts, replies, code, commands or paths are recorded.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { Message } from "@ty-agent/ai"
import { tyHome } from "./session.js"

export interface RunRecord {
    at: string
    model: string
    ms: number
    replies: number
    tools: Record<string, { calls: number; failed: number }>
    input: number
    cached: number
    output: number
    cost: number
    outcome: string
}

const file = () => join(tyHome(), "telemetry.jsonl")

/** Tool names come from the model, so only known ones are written down. */
const KNOWN = new Set(["read", "search", "write", "edit", "bash", "contract"])

export function recorder(model: string) {
    const began = Date.now()
    const record: RunRecord = {
        at: new Date().toISOString(), model, ms: 0, replies: 0, tools: {},
        input: 0, cached: 0, output: 0, cost: 0, outcome: "ok",
    }
    return {
        message(m: Message) {
            if (m.role !== "assistant") return
            record.replies++
            record.input += m.usage.input + m.usage.cacheRead + m.usage.cacheWrite
            record.cached += m.usage.cacheRead
            record.output += m.usage.output
            record.cost += m.usage.cost.total
        },
        tool(name: string, failed: boolean) {
            const tool = record.tools[KNOWN.has(name) ? name : "other"] ??= { calls: 0, failed: 0 }
            tool.calls++
            if (failed) tool.failed++
        },
        end(outcome: string, enabled = true): RunRecord {
            record.outcome = outcome
            record.ms = Date.now() - began
            if (enabled && process.env.TY_TELEMETRY !== "0") {
                try {
                    mkdirSync(tyHome(), { recursive: true, mode: 0o700 })
                    appendFileSync(file(), JSON.stringify(record) + "\n", { mode: 0o600 })
                } catch { /* numbers are never worth stopping work for */ }
            }
            return record
        },
    }
}

export function readRecords(): RunRecord[] {
    let text: string
    try { text = readFileSync(file(), "utf-8") } catch { return [] }
    return text.split("\n").flatMap(line => {
        try { return [JSON.parse(line) as RunRecord] } catch { return [] }
    })
}

export function formatStats(records: RunRecord[]): string {
    if (records.length === 0) return "No usage recorded yet."
    const sum = (list: RunRecord[], pick: (r: RunRecord) => number) => list.reduce((n, r) => n + pick(r), 0)
    const lines = [`${records.length} prompts since ${records[0]!.at.slice(0, 10)}`, "", "By model:"]
    for (const model of new Set(records.map(r => r.model))) {
        const mine = records.filter(r => r.model === model)
        const input = sum(mine, r => r.input)
        lines.push(`  ${model}: ${mine.length} prompts, $${sum(mine, r => r.cost).toFixed(4)}, `
            + `${Math.round(sum(mine, r => r.ms) / mine.length / 1000)}s each, ${input ? Math.round(100 * sum(mine, r => r.cached) / input) : 0}% cached`)
    }
    lines.push("", "Outcomes:")
    for (const outcome of new Set(records.map(r => r.outcome))) {
        lines.push(`  ${outcome}: ${records.filter(r => r.outcome === outcome).length}`)
    }
    const names = new Set(records.flatMap(r => Object.keys(r.tools)))
    if (names.size) lines.push("", "Tools (calls, failed):")
    for (const name of names) {
        lines.push(`  ${name}: ${sum(records, r => r.tools[name]?.calls ?? 0)}, ${sum(records, r => r.tools[name]?.failed ?? 0)}`)
    }
    return lines.join("\n")
}
