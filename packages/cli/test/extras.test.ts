import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { getModel, type AssistantMessage, type Context } from "@ty-agent/ai"
import { TASKS } from "../src/eval/tasks.js"
import { runTask, summarize } from "../src/eval/eval.js"
import { loadInstructions } from "../src/extensions/instructions.js"
import { sandboxAvailable } from "../src/tools/sandbox.js"
import { formatStats, readRecords, recorder } from "../src/session/telemetry.js"

process.env.TY_AGENT_HOME = mkdtempSync(join(tmpdir(), "ty-home-"))
delete process.env.TY_TELEMETRY
const model = getModel("claude-haiku-4-5-20251001")
const reply = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage => ({
    role: "assistant", content, stopReason, api: model.api, provider: model.provider, model: model.id,
    usage: { input: 10, output: 5, cacheRead: 90, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } },
    timestamp: 0,
})

test("usage is counted, and nothing the model said or ran is stored", () => {
    const record = recorder("m")
    record.message(reply([{ type: "text", text: "SECRET" }], "stop"))
    record.tool("bash", true)
    record.tool("SECRET-name", false)
    record.end("proven")
    recorder("m").end("ok", false)
    assert.equal(readRecords().length, 1)
    assert.doesNotMatch(readFileSync(join(process.env.TY_AGENT_HOME!, "telemetry.jsonl"), "utf8"), /SECRET/)
    assert.match(formatStats(readRecords()), /m: 1 prompts, \$0\.5000, \d+s each, 90% cached[\s\S]*bash: 1, 1/)
})

test("AGENTS.md is read, unless it links out of the project", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ty-"))
    writeFileSync(join(cwd, "AGENTS.md"), "Use tabs.")
    assert.match(loadInstructions(cwd).text, /Use tabs/)
    const other = mkdtempSync(join(tmpdir(), "ty-"))
    symlinkSync(join(cwd, "AGENTS.md"), join(other, "AGENTS.md"))
    assert.equal(loadInstructions(other).text, "")
})

/** A model that writes the given files and stops. */
const writes = (files: Record<string, string>) => async function* (_: unknown, context: Context) {
    const message = context.messages.length === 1 && Object.keys(files).length
        ? reply(Object.entries(files).map(([path, content], i) => ({ type: "toolCall" as const, id: String(i), name: "write", arguments: { path, content } })), "toolUse")
        : reply([{ type: "text", text: "done" }], "stop")
    yield { type: "done" as const, reason: "stop" as const, message }
}

test("each eval check fails untouched work and passes a right answer", async () => {
    const answers: Record<string, Record<string, string>> = {
        "write-function": { "slug.js": "module.exports = t => t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')" },
        "fix-bug": { "cart.js": "module.exports = p => p.reduce((a, b) => a + b, 0)" },
        "rename-across-files": Object.fromEntries(Object.entries(TASKS[2]!.files).map(([p, c]) => [p, c.replaceAll("getUsr", "getUser")])),
        "find-fact": { "answer.txt": "8137\n" },
        "edge-cases": { "duration.js": "module.exports = t => { const m = t.match(/^(?:(\\d+)h)?(?:(\\d+)m)?(?:(\\d+)s)?$/); if (!t || !m) throw new Error('bad'); return (+m[1]||0)*3600 + (+m[2]||0)*60 + (+m[3]||0) }" },
        "csv-parser": { "csv.js": `module.exports = text => {
    const rows = []; let row = [], cell = "", quoted = false
    for (let i = 0; i < text.length; i++) {
        const c = text[i]
        if (quoted) { if (c !== '"') cell += c; else if (text[i + 1] === '"') { cell += c; i++ } else quoted = false }
        else if (c === '"') quoted = true
        else if (c === ",") { row.push(cell); cell = "" }
        else if (c === "\\n") { rows.push([...row, cell]); row = []; cell = "" }
        else if (c !== "\\r") cell += c
    }
    if (row.length || cell) rows.push([...row, cell])
    return rows
}` },
        "task-order": { "order.js": `module.exports = tasks => {
    const deps = new Map(Object.entries(tasks))
    for (const list of Object.values(tasks)) for (const d of list) if (!deps.has(d)) deps.set(d, [])
    const done = []
    while (done.length < deps.size) {
        const next = [...deps.keys()].filter(k => !done.includes(k) && deps.get(k).every(d => done.includes(d))).sort()[0]
        if (next === undefined) throw new Error("cycle: " + [...deps.keys()].filter(k => !done.includes(k)).join(", "))
        done.push(next)
    }
    return done
}` },
        "money-split": { "lib/split.js": `module.exports = (total, people) => {
    const cents = Math.round(total * 100), base = Math.floor(cents / people)
    return Array.from({ length: people }, (_, i) => (base + (i < cents - base * people ? 1 : 0)) / 100)
}` },
    }
    for (const task of TASKS) {
        assert.equal((await runTask(task, model, { stream: writes({}) })).passed, false, `${task.name} untouched`)
        const result = await runTask(task, model, { stream: writes(answers[task.name]!) })
        assert.equal(result.passed, true, `${task.name}: ${result.why}`)
    }
})

test("the proof arm gates writes, retries a failed check and is scored", { skip: !sandboxAvailable }, async () => {
    const use = (name: string, args: Record<string, unknown>) =>
        reply([{ type: "toolCall", id: `${name}${JSON.stringify(args).length}`, name, arguments: args }], "toolUse")
    const done = reply([{ type: "text", text: "done" }], "stop")
    const wrong = "module.exports = p => 0"
    const right = "module.exports = p => p.reduce((a, b) => a + b, 0)"
    const script = [
        use("write", { path: "cart.js", content: right }), // refused: no contract yet
        use("contract", { checks: [{ command: "node -e \"process.exit(require('./cart.js')([10,20]) === 30 ? 0 : 1)\"" }] }),
        use("write", { path: "cart.js", content: wrong }),
        done,
        use("write", { path: "cart.js", content: right }), // after Ty reports the failure
        done,
    ]
    const result = await runTask(TASKS[1]!, model, {
        proof: true,
        stream: async function* () { yield { type: "done" as const, reason: "stop" as const, message: script.shift()! } },
    })
    assert.deepEqual([result.passed, result.verdict, result.errored, script.length], [true, "proven", false, 0])
    assert.match(summarize("proof", [result, { ...result, errored: true }]), /1\/1 passed.*1 errored[\s\S]*wrongly 0/)
})
