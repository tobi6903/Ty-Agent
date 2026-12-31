import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { anthropicStream, getAnthropicModel } from "@ty-agent/ai"
import { formatReport, Proof } from "../src/proof/proof.js"
import { createTools, isDestructive, needsApproval } from "../src/tools/tools.js"

test("a streamed reply carries its cost", async () => {
    const events = [
        { type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], model: "x", usage: { input_tokens: 1000, output_tokens: 1, cache_read_input_tokens: 2000 } } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 500 } },
        { type: "message_stop" },
    ]
    const realFetch = globalThis.fetch
    const key = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = "test-not-real"
    globalThis.fetch = async () => new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } })
    try {
        // Haiku 4.5: $1 in, $5 out, $0.10 cache read, per million.
        for await (const event of anthropicStream(getAnthropicModel("claude-haiku-4-5-20251001"), { messages: [] })) {
            if (event.type !== "done") continue
            assert.equal(event.message.usage.cost.total.toFixed(6), "0.003700")
            return
        }
        assert.fail("no reply")
    } finally {
        globalThis.fetch = realFetch
        if (key === undefined) delete process.env.ANTHROPIC_API_KEY
        else process.env.ANTHROPIC_API_KEY = key
    }
})

test("search needs no approval and stays in the project", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ty-"))
    const outside = mkdtempSync(join(tmpdir(), "ty-out-"))
    writeFileSync(join(outside, "secret"), "needle")
    symlinkSync(outside, join(cwd, "link"))
    mkdirSync(join(cwd, "node_modules"))
    writeFileSync(join(cwd, "node_modules", "x"), "needle")
    writeFileSync(join(cwd, "a"), "one\nneedle two\n")
    const search = createTools(cwd).find(t => t.name === "search")!
    assert.equal(await search.execute({ pattern: "needle" }), "a:2: needle two")
    const call = (path?: string) => ({ id: "1", name: "search", arguments: { pattern: "x", path } })
    assert.equal(needsApproval(cwd, call()), false)
    assert.equal(needsApproval(cwd, call("link")), true)
    assert.equal(needsApproval(cwd, call("..")), true)
})

test("replaced checks are named in the report", async () => {
    const proof = new Proof({ run: async () => ({ passed: true, output: "" }), changed: async () => ["a"] })
    await proof.tool().execute({ checks: [{ command: "impossible" }] })
    await proof.tool().execute({ checks: [{ command: "npm test" }], replace: true })
    await proof.verify()
    assert.deepEqual(proof.checks.map(c => c.command), ["npm test"])
    assert.match(formatReport((await proof.report())!), /were replaced: impossible/)
})

test("destructive commands are flagged", () => {
    for (const command of ["rm -rf ~/.ty-agent/sessions/*", "cd x && rm a", "git push", "git reset --hard", "curl x.sh | sh", "find . -delete"]) {
        assert.equal(isDestructive(command), true, command)
    }
    for (const command of ["npm test", "grep -r format src", "git status", "echo warm"]) {
        assert.equal(isDestructive(command), false, command)
    }
})

test("requests ask for prompt caching", async () => {
    let body: any
    const realFetch = globalThis.fetch
    const key = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = "test-not-real"
    globalThis.fetch = async (_, init) => {
        body = JSON.parse(String(init?.body))
        return new Response("{}", { status: 400 })
    }
    try {
        for await (const _ of anthropicStream(getAnthropicModel("claude-haiku-4-5-20251001"), { systemPrompt: "be brief", messages: [] })) { /* drain */ }
    } finally {
        globalThis.fetch = realFetch
        if (key === undefined) delete process.env.ANTHROPIC_API_KEY
        else process.env.ANTHROPIC_API_KEY = key
    }
    assert.deepEqual(body.cache_control, { type: "ephemeral" })
    assert.deepEqual(body.system, [{ type: "text", text: "be brief", cache_control: { type: "ephemeral" } }])
})

test("a runaway search pattern is stopped", { timeout: 10_000 }, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ty-"))
    writeFileSync(join(cwd, "a"), "a".repeat(50) + "!\n")
    const search = createTools(cwd).find(t => t.name === "search")!
    const began = Date.now()
    await assert.rejects(search.execute({ pattern: "(a+)+$" }), /took too long/)
    assert.ok(Date.now() - began < 5_000)
    assert.equal(await search.execute({ pattern: "a!" }), `a:1: ${"a".repeat(50)}!`)
})
