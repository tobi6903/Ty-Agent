import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { getAnthropicModel, type AssistantMessage, type Context } from "@ty-agent/ai"
import { applyAttempt, race } from "../src/proof/race.js"
import { runCommand } from "../src/tools/tools.js"

process.env.TY_AGENT_HOME = mkdtempSync(join(tmpdir(), "ty-home-"))
const model = getAnthropicModel("claude-haiku-4-5-20251001")

const reply = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage => ({
    role: "assistant", content, stopReason, api: model.api, provider: model.provider, model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    timestamp: 0,
})
const write = (path: string, content: string) =>
    reply([{ type: "toolCall", id: path + content, name: "write", arguments: { path, content } }], "toolUse")

/** Attempt 1 is wrong until told so, 2 is right and wordy, 3 tries to escape and fails. */
function stream(cwd: string) {
    return async function* (_: unknown, context: Context) {
        const system = context.systemPrompt!
        const last = context.messages.at(-1)!
        const retry = last.role === "user" && String(last.content).startsWith("[Ty check]")
        const stop = reply([{ type: "text", text: "done" }], "stop")
        let message = stop
        if (system.includes("smallest")) {
            if (context.messages.length === 1) message = write("answer", "wrong\n")
            else if (retry) message = write("answer", "right\n")
        } else if (system.includes("root cause")) {
            if (context.messages.length === 1) message = write("answer", "right\nand\nmore\n")
        } else if (context.messages.length === 1) {
            message = write(join(cwd, "answer"), "right\n")
        }
        yield { type: "done" as const, reason: "stop" as const, message }
    }
}

test("race judges attempts in copies and applies only the chosen one", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ty-")))
    writeFileSync(join(cwd, "answer"), "none\n")
    const result = await race({
        cwd, task: "answer right", count: 3, model, stream: stream(cwd), log: () => {},
        checks: [{ command: "grep -q right answer" }],
        run: async (dir, command) => runCommand(command, dir, 10_000)
            .then(output => ({ passed: true, output }), error => ({ passed: false, output: String(error) })),
    })
    const get = () => readFileSync(join(cwd, "answer"), "utf-8")
    assert.deepEqual(result.attempts.map(a => [a.id, a.passed]), [[1, true], [2, true], [3, false]])
    assert.equal(get(), "none\n", "the project is untouched during the race")

    assert.deepEqual(await applyAttempt(cwd, result.attempts[0]!, ["answer"]), ["answer"])
    assert.equal(get(), "none\n")
    await applyAttempt(cwd, result.attempts[0]!, [])
    assert.equal(get(), "right\n")

    await result.cleanup()
    assert.equal(existsSync(result.attempts[0]!.dir), false)
})
