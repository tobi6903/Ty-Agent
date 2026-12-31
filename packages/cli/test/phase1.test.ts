import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, appendFileSync, writeFileSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { agentLoop, type AgentEvent } from "@ty-agent/agent"
import { getAnthropicModel, type AssistantMessage, type Message } from "@ty-agent/ai"
import { convertMessages } from "../../ai/src/api/anthropic-messages.js"
import { listSessions, newSession, openSession } from "../src/session/session.js"
import { createTools, isInside, needsApproval } from "../src/tools/tools.js"

const temp = () => mkdtempSync(join(tmpdir(), "ty-"))
const model = getAnthropicModel("claude-haiku-4-5-20251001")
const user = (content: string): Message => ({ role: "user", content, timestamp: 0 })

function reply(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
    return {
        role: "assistant", content, stopReason, api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        timestamp: 0,
    }
}

/** A model that returns the given replies in order and records what it was sent. */
function fake(replies: AssistantMessage[]) {
    const seen: number[] = []
    const stream = async function* (_: unknown, context: { messages: Message[] }) {
        seen.push(context.messages.length)
        const message = replies.shift()!
        yield { type: "done" as const, reason: "stop" as const, message }
    }
    return { seen, stream }
}

const call = (id: string, name: string, args: Record<string, any>) =>
    reply([{ type: "toolCall", id, name, arguments: args }], "toolUse")

test("chat keeps history and runs tools", async () => {
    const cwd = temp()
    const { seen, stream } = fake([call("1", "write", { path: "a.txt", content: "hi" }), reply([{ type: "text", text: "done" }], "stop")])
    const history = [user("one"), reply([{ type: "text", text: "ok" }], "stop"), user("two")]
    const added = await agentLoop(history, { model, tools: createTools(cwd) }, stream, () => {})
    assert.deepEqual(seen, [3, 5])
    assert.deepEqual(added.map(m => m.role), ["assistant", "toolResult", "assistant"])
    assert.equal(history.length, 3)
    assert.equal(readFileSync(join(cwd, "a.txt"), "utf-8"), "hi")
})

test("a declined tool does not run", async () => {
    const cwd = temp()
    const { stream } = fake([call("1", "bash", { command: "touch x" }), reply([], "stop")])
    const added = await agentLoop([user("go")], { model, tools: createTools(cwd), approve: async () => false }, stream, () => {})
    assert.equal(added[1]?.role === "toolResult" && added[1].isError, true)
    assert.throws(() => readFileSync(join(cwd, "x")))
})

test("model errors are reported and not saved", async () => {
    const events: AgentEvent[] = []
    const stream = async function* () {
        yield { type: "error" as const, reason: "error" as const, error: { ...reply([], "error"), errorMessage: "boom" } }
    }
    const added = await agentLoop([user("go")], { model }, stream, e => events.push(e))
    assert.equal(added.length, 0)
    assert.ok(events.some(e => e.type === "error" && e.error === "boom"))
})

test("edit, read and bash", async () => {
    const cwd = temp()
    const tools = createTools(cwd)
    const [read, edit, bash] = ["read", "edit", "bash"].map(name => tools.find(t => t.name === name))
    writeFileSync(join(cwd, "f"), "a b a")
    await assert.rejects(edit!.execute({ path: "f", old_text: "a", new_text: "c" }), /2 times/)
    await edit!.execute({ path: "f", old_text: "b", new_text: "$&" })
    assert.equal(await read!.execute({ path: "f" }), "a $& a")
    assert.equal(await bash!.execute({ command: "echo hi" }), "hi\n")
    await assert.rejects(bash!.execute({ command: "exit 3" }), /Exit code 3/)
    await assert.rejects(bash!.execute({ command: "sleep 5", timeout: 0.2 }), /Timed out/)
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 100)
    await assert.rejects(bash!.execute({ command: "sleep 5" }, stop.signal), /Interrupted/)
})

test("reads outside the project need approval", () => {
    const cwd = temp()
    symlinkSync(tmpdir(), join(cwd, "out"))
    assert.equal(isInside(cwd, "src/new.ts"), true)
    for (const path of ["../x", "/etc/hosts", "out/x"]) {
        assert.equal(needsApproval(cwd, { id: "1", name: "read", arguments: { path } }), true, path)
    }
})

test("sessions survive restarts and crashes", () => {
    process.env.TY_AGENT_HOME = temp()
    const session = newSession("/p")
    session.add(user("hello"))
    session.add(call("9", "bash", { command: "ls" }))
    appendFileSync(session.file, '\n{"type":"mess')
    assert.equal(listSessions("/p")[0]?.title, "hello")
    const loaded = openSession("/p", session.id)
    assert.deepEqual(loaded.messages.map(m => m.role), ["user", "assistant", "toolResult"])
    assert.throws(() => openSession("/p", "../../etc"))
})

test("request format: grouped results, kept signatures", () => {
    const first = reply([
        { type: "thinking", thinking: "", thinkingSignature: "sig" },
        { type: "toolCall", id: "1", name: "read", arguments: {} },
        { type: "toolCall", id: "2", name: "read", arguments: {} },
    ], "toolUse")
    const result = (id: string): Message => ({ role: "toolResult", toolCallId: id, toolName: "read", content: [], isError: false, timestamp: 0 })
    const sent = convertMessages([user("go"), first, result("1"), result("2")], model.id)
    assert.deepEqual(sent.map(m => m.role), ["user", "assistant", "user"])
    assert.equal((sent[1]!.content as any)[0].signature, "sig")
    assert.equal((sent[2]!.content as any).length, 2)
    const other = convertMessages([user("go"), first], "another-model")
    assert.ok(!(other[1]!.content as any).some((b: any) => b.type === "thinking"))
})
