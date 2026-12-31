import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { agentLoop } from "@ty-agent/agent"
import { getAnthropicModel, type AssistantMessage, type Context, type Message } from "@ty-agent/ai"
import { compactLimit, contextSize, summarize, SUMMARY } from "../src/session/compact.js"
import { Guard } from "../src/proof/guard.js"
import { sandboxAvailable } from "../src/tools/sandbox.js"
import { newSession, openSession } from "../src/session/session.js"
import { runCommand } from "../src/tools/tools.js"

process.env.TY_AGENT_HOME = mkdtempSync(join(tmpdir(), "ty-home-"))
const model = getAnthropicModel("claude-haiku-4-5-20251001")
const user = (content: string): Message => ({ role: "user", content, timestamp: 0 })
const reply = (text: string, input = 0): AssistantMessage => ({
    role: "assistant", content: [{ type: "text", text }], stopReason: "stop", api: model.api, provider: model.provider, model: model.id,
    usage: { input, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    timestamp: 0,
})

test("sandboxed commands cannot write outside or read secrets", { skip: !sandboxAvailable }, async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ty-")))
    const outside = join(homedir(), `.ty-sandbox-test-${process.pid}`)
    const run = (command: string) => runCommand(command, cwd, 10_000)
    try {
        await run("echo ok > inside && cat inside && echo tmp > \"$TMPDIR/ty-probe\" && node -e 'console.log(1)'")
        await assert.rejects(run(`echo x > '${outside}'`), /not permitted/)
        assert.equal(existsSync(outside), false)

        writeFileSync(join(process.env.TY_AGENT_HOME!, "secret"), "s3cret")
        await assert.rejects(run(`cat '${process.env.TY_AGENT_HOME}/secret'`), /not permitted/)

        mkdirSync(join(cwd, ".git", "hooks"), { recursive: true })
        await assert.rejects(run("echo x > .git/hooks/pre-commit"), /not permitted/)
    } finally {
        rmSync(outside, { force: true })
    }
})

test("guard stops repeated failures and pushing after refusals", () => {
    const guard = new Guard()
    const bash = { id: "1", name: "bash", arguments: { command: "x" } }
    for (let i = 0; i < 3; i++) {
        assert.equal(guard.blocks(bash), undefined)
        guard.finished(bash, true)
    }
    assert.match(guard.blocks(bash)!, /failed 3 times/)
    guard.finished({ id: "2", name: "edit", arguments: {} }, false)
    assert.equal(guard.blocks(bash), undefined)
    for (let i = 0; i < 3; i++) guard.declined()
    assert.match(guard.blocks(bash)!, /declined/)
    assert.equal(guard.blocks({ ...bash, name: "read" }), undefined)
})

test("size comes from the last real count plus what followed", () => {
    assert.equal(compactLimit(model), 140_000)
    const size = contextSize([user("a"), reply("b", 1000), user("x".repeat(400))])
    assert.ok(size > 1100 && size < 1120, String(size))
})

test("a summary replaces the chat, survives reopening, and can be undone past", async () => {
    const session = newSession("/c")
    for (const text of ["first", "second"]) {
        session.beginTurn()
        session.add(user(text))
        session.add(reply(`did ${text}`))
    }
    session.beginTurn()
    session.add(user("third"))
    let sent: Context | undefined
    const { message } = await summarize(session.messages, model, async function* (_, context) {
        sent = context
        yield { type: "done" as const, reason: "stop" as const, message: reply("we did two things") }
    })
    assert.match(String(sent!.messages[0]!.content), /did first/)
    session.compact(message)
    session.add(reply("did third"))

    const loaded = openSession("/c", session.id)
    assert.equal(loaded.messages.length, 2)
    assert.ok(String(loaded.messages[0]!.content).startsWith(SUMMARY))
    assert.match(String(loaded.messages[0]!.content), /third$/)
    for (const s of [session, loaded]) {
        s.undo()
        assert.deepEqual(s.messages.map(m => m.role), ["user", "assistant", "user", "assistant"])
    }
})

test("the loop carries on with replaced messages", async () => {
    const seen: number[] = []
    await agentLoop([user("a"), reply("b"), user("c")], { model, prepare: async () => [user("summary")] },
        async function* (_, context) {
            seen.push(context.messages.length)
            yield { type: "done" as const, reason: "stop" as const, message: reply("ok") }
        }, () => {})
    assert.deepEqual(seen, [1])
})
