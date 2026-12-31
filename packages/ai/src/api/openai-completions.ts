/** Streaming for APIs that follow OpenAI's chat completions format, such as Gemini and Groq. */
import type {
    AssistantMessage,
    Context,
    Message,
    Model,
    StreamFunction,
    StreamOptions,
    TextContent,
    ToolCall,
} from "../types.js"
import { AssistantMessageEventStream } from "../utils/event-stream.js"

const KEYS: Record<string, string[]> = {
    gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    groq: ["GROQ_API_KEY"],
}
const RETRIES = 3
const MAX_WAIT = 60

export function convertToOpenAI(context: Context, model: Model): object[] {
    const gemini = model.provider === "gemini"
    const out: object[] = []
    if (context.systemPrompt) out.push({ role: "system", content: context.systemPrompt })

    for (const msg of context.messages) {
        if (msg.role === "user") {
            out.push({
                role: "user",
                content: typeof msg.content === "string"
                    ? msg.content
                    : msg.content.map(b => b.type === "text"
                        ? { type: "text", text: b.text }
                        : { type: "image_url", image_url: { url: `data:${b.mimeType};base64,${b.data}` } }),
            })
        } else if (msg.role === "assistant") {
            const text = msg.content.map(c => c.type === "text" ? c.text : "").join("")
            const calls = msg.content.filter(c => c.type === "toolCall")
            if (!text && calls.length === 0) continue
            out.push({
                role: "assistant",
                content: text || null,
                ...(calls.length && {
                    tool_calls: calls.map((c, i) => {
                        // Gemini refuses a turn whose first call has no thought signature.
                        // Calls made by another model have none, so this skips the check.
                        const own = msg.provider === model.provider ? c.extra : undefined
                        const extra = own ?? (gemini && i === 0
                            ? { google: { thought_signature: "skip_thought_signature_validator" } } : undefined)
                        return {
                            id: c.id,
                            type: "function",
                            function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
                            ...(extra ? { extra_content: extra } : {}),
                        }
                    }),
                }),
            })
        } else {
            out.push({
                role: "tool",
                tool_call_id: msg.toolCallId,
                content: msg.content.map(c => (c as TextContent).text).join(""),
                // Groq rejects "name"; Gemini uses it.
                ...(gemini ? { name: msg.toolName } : {}),
            })
        }
    }
    return out
}

function body(model: Model, context: Context, options?: StreamOptions) {
    const limit = options?.maxTokens ?? model.maxTokens
    return {
        model: model.id,
        messages: convertToOpenAI(context, model),
        stream: true,
        stream_options: { include_usage: true },
        ...(model.provider === "groq" ? { max_completion_tokens: limit } : { max_tokens: limit }),
        ...(context.tools?.length && {
            tools: context.tools.map(t => ({
                type: "function",
                function: { name: t.name, description: t.description, parameters: { type: "object", ...t.parameters } },
            })),
        }),
        ...(options?.temperature !== undefined && { temperature: options.temperature }),
    }
}

/** Waits out short rate limits, which free plans hit often. */
async function request(url: string, key: string, payload: object, signal?: AbortSignal): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
        const response = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
            body: JSON.stringify(payload),
            signal,
        })
        if (response.ok) return response
        const wait = Number(response.headers.get("retry-after") ?? 2 ** attempt)
        if ((response.status !== 429 && response.status !== 503) || attempt >= RETRIES || !(wait <= MAX_WAIT)) {
            throw new Error(`${response.status} ${(await response.text()).slice(0, 600)}`)
        }
        await response.body?.cancel()
        await new Promise<void>((resolve, reject) => {
            const stop = () => { clearTimeout(timer); reject(new Error("Aborted")) }
            const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve() }, wait * 1000)
            signal?.addEventListener("abort", stop, { once: true })
        })
    }
}

/** The JSON objects of a server-sent event stream. */
async function* chunks(response: Response): AsyncGenerator<any> {
    let buffer = ""
    const decoder = new TextDecoder()
    for await (const bytes of response.body!) {
        buffer += decoder.decode(bytes, { stream: true })
        const lines = buffer.split("\n")
        buffer = lines.pop()!
        for (const line of lines) {
            if (!line.startsWith("data:")) continue
            const data = line.slice(5).trim()
            if (data === "[DONE]") return
            const chunk = JSON.parse(data)
            if (chunk.error) throw new Error(chunk.error.message ?? JSON.stringify(chunk.error))
            yield chunk
        }
    }
}

function count(output: AssistantMessage, model: Model, raw: any) {
    const prompt = raw.prompt_tokens ?? 0
    const cached = raw.prompt_tokens_details?.cached_tokens ?? 0
    const { usage } = output
    usage.input = prompt - cached
    usage.cacheRead = cached
    // Some servers leave reasoning tokens out of completion_tokens but not out of the total.
    usage.output = Math.max(raw.completion_tokens ?? 0, (raw.total_tokens ?? 0) - prompt)
    usage.totalTokens = prompt + usage.output
    usage.cost.input = usage.input * model.cost.input / 1_000_000
    usage.cost.output = usage.output * model.cost.output / 1_000_000
    usage.cost.cacheRead = cached * model.cost.cacheRead / 1_000_000
    usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead
}

export const stream: StreamFunction = (model, context, options) => {
    const events = new AssistantMessageEventStream()
    const output: AssistantMessage = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "pending",
        timestamp: Date.now(),
    }

    void (async () => {
        try {
            const names = KEYS[model.provider] ?? []
            const key = names.map(n => process.env[n]).find(Boolean)
            if (!key) throw new Error(`Set ${names[0]} to use ${model.name}.`)
            events.push({ type: "start", partial: output })
            const response = await request(`${model.baseUrl}/chat/completions`, key, body(model, context, options), options?.signal)

            let text: TextContent | undefined
            let finish: string | undefined
            const calls: { call: ToolCall; json: string; index?: number }[] = []

            for await (const chunk of chunks(response)) {
                const usage = chunk.usage ?? chunk.x_groq?.usage
                if (usage) count(output, model, usage)
                const choice = chunk.choices?.[0]
                if (!choice) continue
                if (choice.finish_reason) finish = choice.finish_reason

                if (choice.delta?.content) {
                    if (!text) output.content.push(text = { type: "text", text: "" })
                    text.text += choice.delta.content
                    events.push({ type: "text_delta", contentIndex: output.content.indexOf(text), delta: choice.delta.content, partial: output })
                }

                for (const part of choice.delta?.tool_calls ?? []) {
                    // Servers differ: match on the id if there is one, else on the position.
                    let entry = part.id ? calls.find(c => c.call.id === part.id)
                        : calls.find(c => c.index === part.index) ?? calls.at(-1)
                    if (!entry) {
                        const call: ToolCall = {
                            type: "toolCall",
                            id: part.id || `call_${Date.now().toString(36)}_${calls.length}`,
                            name: "",
                            arguments: {},
                        }
                        calls.push(entry = { call, json: "", index: part.index })
                        output.content.push(call)
                        events.push({ type: "toolcall_start", contentIndex: output.content.length - 1, partial: output })
                    }
                    if (part.function?.name) entry.call.name = part.function.name
                    if (part.extra_content) entry.call.extra = part.extra_content
                    if (part.function?.arguments) {
                        entry.json += part.function.arguments
                        events.push({ type: "toolcall_delta", contentIndex: output.content.indexOf(entry.call), delta: part.function.arguments, partial: output })
                    }
                }
            }

            for (const { call, json } of calls) {
                try { call.arguments = JSON.parse(json || "{}") } catch { /* the tool will say what is missing */ }
                events.push({ type: "toolcall_end", contentIndex: output.content.indexOf(call), toolCall: call, partial: output })
            }

            if (!finish) throw new Error("Stream ended without a stop reason")
            if (finish === "length") output.stopReason = "length"
            else if (calls.length) output.stopReason = "toolUse" // some servers say "stop" here
            else if (finish === "stop") output.stopReason = "stop"
            else throw new Error(`The model stopped early: ${finish}`)

            events.push({ type: "done", reason: output.stopReason as "stop" | "length" | "toolUse", message: output })
        } catch (error) {
            output.stopReason = options?.signal?.aborted ? "aborted" : "error"
            output.errorMessage = error instanceof Error ? error.message : String(error)
            events.push({ type: "error", reason: output.stopReason, error: output })
        }
        events.end(output)
    })()

    return events
}
