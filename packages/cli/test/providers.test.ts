import assert from "node:assert/strict"
import { test } from "node:test"
import { agentLoop } from "@ty-agent/agent"
import { getModel, streamModel, type Message } from "@ty-agent/ai"
import { convertMessages } from "../../ai/src/api/anthropic-messages.js"
import { convertToOpenAI } from "../../ai/src/api/openai-completions.js"

const sse = (chunks: object[]) => {
    const text = chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n"
    // Cut in small pieces, as a network would.
    return new Response(new ReadableStream({
        start(controller) {
            for (let i = 0; i < text.length; i += 7) controller.enqueue(new TextEncoder().encode(text.slice(i, i + 7)))
            controller.close()
        },
    }))
}
const delta = (d: object, finish: string | null = null) => ({ choices: [{ delta: d, finish_reason: finish }] })
const signature = { google: { thought_signature: "sig" } }

/** Runs one tool round trip against canned replies and returns what was sent. */
async function roundTrip(id: string, env: string) {
    const bodies: any[] = []
    const replies = [
        sse([
            delta({ tool_calls: [{ index: 0, id: "c.1", function: { name: "echo", arguments: "{\"a\":" }, extra_content: signature }] }),
            delta({ tool_calls: [{ index: 0, function: { arguments: "1}" } }] }, "stop"),
            { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, prompt_tokens_details: { cached_tokens: 400 } } },
        ]),
        sse([delta({ content: "do" }), delta({ content: "ne" }, "stop")]),
    ]
    const realFetch = globalThis.fetch
    const old = process.env[env]
    process.env[env] = "test-not-real"
    globalThis.fetch = async (_, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return replies.shift()!
    }
    try {
        const added = await agentLoop(
            [{ role: "user", content: "go", timestamp: 0 }],
            { model: getModel(id), tools: [{ name: "echo", description: "", parameters: {}, execute: async args => `got ${args.a}` }] },
            (m, c, o) => streamModel(m, c, o), () => {},
        )
        return { bodies, added }
    } finally {
        globalThis.fetch = realFetch
        if (old === undefined) delete process.env[env]
        else process.env[env] = old
    }
}

test("gemini: tool call round trip keeps the thought signature", async () => {
    const { bodies, added } = await roundTrip("gemini-3.8-flash", "GEMINI_API_KEY")
    assert.deepEqual(added.map(m => m.role), ["assistant", "toolResult", "assistant"])
    const [, call, result] = bodies[1].messages
    assert.deepEqual(call.tool_calls[0].extra_content, signature)
    assert.equal(call.tool_calls[0].function.arguments, "{\"a\":1}")
    assert.deepEqual([result.role, result.content, result.name], ["tool", "got 1", "echo"])
    assert.equal(bodies[0].tools[0].function.parameters.type, "object")
    const usage = added[0]!.role === "assistant" ? added[0]!.usage : undefined
    assert.deepEqual([usage!.input, usage!.cacheRead, usage!.output], [600, 400, 100])
    assert.ok(usage!.cost.total > 0)
})

test("groq: no name on tool results, and its own limit field", async () => {
    const { bodies, added } = await roundTrip("openai/gpt-oss-120b", "GROQ_API_KEY")
    assert.equal("name" in bodies[1].messages[2], false)
    assert.equal(bodies[0].max_completion_tokens, 4096)
    assert.equal(added.at(-1)!.role === "assistant" && (added.at(-1)!.content as any)[0].text, "done")
})

test("history moves between providers", async () => {
    const { added } = await roundTrip("openai/gpt-oss-20b", "GROQ_API_KEY")
    const history: Message[] = [{ role: "user", content: "go", timestamp: 0 }, ...added]
    const toGemini = convertToOpenAI({ messages: history }, getModel("gemini-3.8-flash")) as any[]
    assert.match(toGemini[1].tool_calls[0].extra_content.google.thought_signature, /skip/)
    const toClaude = convertMessages(history, "claude-haiku-4-5-20251001") as any[]
    assert.equal(toClaude[1].content[0].id, "c_1")
    assert.equal(toClaude[2].content[0].tool_use_id, "c_1")
})

test("a missing key and an unknown model say what to do", async () => {
    const old = process.env.GROQ_API_KEY
    delete process.env.GROQ_API_KEY
    try {
        for await (const event of streamModel(getModel("groq:some-model"), { messages: [] })) {
            if (event.type === "error") assert.match(event.error.errorMessage!, /Set GROQ_API_KEY/)
        }
    } finally {
        if (old !== undefined) process.env.GROQ_API_KEY = old
    }
    assert.throws(() => getModel("nope"), /gemini:<id>/)
})
