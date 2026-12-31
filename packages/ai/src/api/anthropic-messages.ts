import Anthropic from "@anthropic-ai/sdk";

import type {
    Api,
    AssistantMessage,
    Context,
    Message,
    Model,
    StopReason,
    StreamFunction,
    StreamOptions,
    TextContent,
    ThinkingContent,
    ToolCall,
    ToolResultMessage,
} from "../types.js"
import { AssistantMessageEventStream, EventStream } from "../utils/event-stream.js";
import { isOAuthToken, readClaudeOAuthToken } from "../auth/credentials.js";

/** Ids made by other providers may hold characters this API refuses. */
const safeId = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_")

/**
 * The SDK does not always notice a cancel: not while it waits to retry a busy
 * server, and not always while it waits for the first words of a reply. Without
 * this, Ctrl+C could seem to do nothing. It stops waiting at once.
 */
function unlessAborted<T>(signal: AbortSignal | undefined, work: PromiseLike<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        const abort = () => reject(new Error("Request was aborted."))
        if (signal?.aborted) abort()
        else signal?.addEventListener("abort", abort, { once: true })
        work.then(resolve, reject)
        work.then(() => signal?.removeEventListener("abort", abort), () => signal?.removeEventListener("abort", abort))
    })
}

async function* untilAborted<T>(signal: AbortSignal | undefined, source: AsyncIterable<T>): AsyncGenerator<T> {
    const iterator = source[Symbol.asyncIterator]()
    while (true) {
        const next = await unlessAborted(signal, iterator.next())
        if (next.done) return
        yield next.value
    }
}

export function convertMessages(messages: Message[], modelId: string): Anthropic.MessageParam[] {
    const result: Anthropic.MessageParam[] = []

    // The API expects all results of one turn in a single user message.
    function pushUser(blocks: Anthropic.ContentBlockParam[]) {
        const last = result[result.length - 1]
        if (last?.role === "user") (last.content as Anthropic.ContentBlockParam[]).push(...blocks)
        else result.push({ role: "user", content: blocks })
    }

    for (const msg of messages) {
        if (msg.role === "user") {
            pushUser(typeof msg.content === "string"
                ? [{ type: "text", text: msg.content }]
                : msg.content.map(block =>
                    block.type === "text"
                        ? { type: "text" as const, text: block.text }
                        : {
                            type: "image" as const,
                            source: {
                                type: "base64" as const,
                                media_type: block.mimeType as "image/jpeg" | "image/png",
                                data: block.data,
                            },
                        }
                ))

        } else if (msg.role === "assistant") {
            const blocks: Anthropic.ContentBlockParam[] = []
            for (const block of msg.content) {
                if (block.type === "text") {
                    if (block.text) blocks.push({ type: "text", text: block.text })
                } else if (block.type === "thinking") {
                    // Signatures belong to the model that produced them.
                    if (msg.model !== modelId) continue
                    if (block.redactedData) {
                        blocks.push({ type: "redacted_thinking", data: block.redactedData } as any)
                    } else if (block.thinkingSignature) {
                        blocks.push({
                            type: "thinking",
                            thinking: block.thinking,
                            signature: block.thinkingSignature,
                        } as any)
                    }
                } else if (block.type === "toolCall") {
                    blocks.push({
                        type: "tool_use",
                        id: safeId(block.id),
                        name: block.name,
                        input: block.arguments ?? {}
                    })
                }
            }

            if (blocks.length > 0) result.push({ role: "assistant", content: blocks })

        } else if (msg.role === "toolResult") {
            pushUser([{
                type: "tool_result",
                tool_use_id: safeId(msg.toolCallId),
                content: msg.content.map(c => ({
                    type: "text" as const,
                    text: (c as TextContent).text
                })),
                is_error: msg.isError
            }])
        }
    }

    return result
}


function convertTools(tools: Context["tools"]): Anthropic.Tool[] {
    if (!tools || tools.length === 0) return []

    return tools.map(tool => ({
        name: tool.name,
        description: tool.description,
        input_schema: {
            type: "object" as const,
            ...(tool.parameters as any),
        }
    }))
}

//Antropic to ours
function mapStopReason(reason: string): StopReason {
    switch (reason) {
        case "end_turn": return "stop"
        case "max_tokens": return "length"
        case "tool_use": return "toolUse"
        default: return "stop"
    }
}

export const stream: StreamFunction = (
    model: Model,
    context: Context,
    options?: StreamOptions
): AssistantMessageEventStream => {
    const eventStream = new AssistantMessageEventStream()

        ; (async () => {

            const output: AssistantMessage = {
                role: "assistant",
                content: [],
                api: model.api as Api,
                provider: model.provider,
                model: model.id,
                usage: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "pending",
                timestamp: Date.now(),
            }

            try {
                // const apiKey = process.env.ANTHROPIC_API_KEY
                // if (!apiKey) throw new Error("ANTHROPIC_API_KEY not set")
                // const oauthToken = !apiKey ? readClaudeOAuthToken() : undefined
                // const token = apiKey ?? oauthToken
                // if (!token) throw new Error("No auth found. Set ANTHROPIC_API_KEY or log in via Claude Code.")

                const token = process.env.ANTHROPIC_API_KEY ?? readClaudeOAuthToken()
                if (!token) throw new Error(
                    "No auth found. Set ANTHROPIC_API_KEY or log in with pi."
                )

                // const client = new Anthropic({ apiKey: apiKey, baseURL: model.baseUrl })

                const usingOAuth = isOAuthToken(token)
                const client = usingOAuth
                    ? new Anthropic({
                        apiKey: null,
                        authToken: token,
                        baseURL: model.baseUrl,
                        dangerouslyAllowBrowser: true,
                        defaultHeaders: {
                            "anthropic-beta": "claude-code-20250219,oauth-2025-04-20",
                            "user-agent": "claude-cli/2.1.75",
                            "x-app": "cli",
                        },
                    })
                    : new Anthropic({ apiKey: token, baseURL: model.baseUrl })

                eventStream.push({ type: "start", partial: output })

                const sdkStream = await unlessAborted(options?.signal, client.messages.create({
                    model: model.id,
                    // Caching: repeated input is billed at a fraction of the price.
                    // The top-level field moves a cache point to the end of the
                    // conversation; the one on the system prompt lets new
                    // conversations reuse the tools and instructions.
                    ...({ cache_control: { type: "ephemeral" } } as {}),
                    system: context.systemPrompt
                        ? [{ type: "text" as const, text: context.systemPrompt, cache_control: { type: "ephemeral" as const } }]
                        : undefined,
                    messages: convertMessages(context.messages, model.id),
                    tools: convertTools(context.tools),
                    max_tokens: options?.maxTokens ?? model.maxTokens,
                    stream: true,
                }, {
                    signal: options?.signal
                    //signal is an AbortSignal — a standard JavaScript mechanism to cancel an in-progress async operation.
                }))
                type Block = (TextContent | ThinkingContent | (ToolCall & { partialJson: string })) & { index: number }

                const blocks = output.content as Block[]
                for await (const event of untilAborted(options?.signal, sdkStream)) {
                    if (event.type === "message_start") {
                        output.usage.input = event.message.usage.input_tokens ?? 0
                        output.usage.output = event.message.usage.output_tokens ?? 0
                        output.usage.cacheRead = event.message.usage.cache_read_input_tokens ?? 0
                        output.usage.cacheWrite = event.message.usage.cache_creation_input_tokens ?? 0
                        output.usage.totalTokens = output.usage.input + output.usage.output
                    } else if (event.type === "content_block_start") {
                        if (event.content_block.type === "text") {
                            const block: Block = { type: "text", text: "", index: event.index }
                            output.content.push(block)
                            eventStream.push({
                                type: "text_delta", contentIndex: output.content.length - 1,
                                delta: "", partial: output
                            })
                        } else if (event.content_block.type === "thinking") {
                            const block: Block = { type: "thinking", thinking: "", index: event.index }
                            output.content.push(block)
                            eventStream.push({ type: "thinking_delta", contentIndex: output.content.length - 1, delta: "", partial: output })
                        } else if ((event.content_block as any).type === "redacted_thinking") {
                            output.content.push({
                                type: "thinking", thinking: "",
                                redactedData: (event.content_block as any).data, index: event.index,
                            } as Block)
                        } else if (event.content_block.type === "tool_use") {
                            const block: Block = {
                                type: "toolCall",
                                id: event.content_block.id,
                                name: event.content_block.name,
                                arguments: {},
                                partialJson: "",
                                index: event.index,
                            }
                            output.content.push(block)
                            eventStream.push({ type: "toolcall_start", contentIndex: output.content.length - 1, partial: output })
                        }
                    } else if (event.type === "content_block_delta") {
                        const idx = blocks.findIndex(b => b.index === event.index)
                        const block = blocks[idx]

                        if (event.delta.type === "text_delta" && block?.type === "text") {
                            block.text += event.delta.text
                            eventStream.push({
                                type: "text_delta", contentIndex: idx,
                                delta: event.delta.text, partial: output
                            })
                        } else if (event.delta.type === "thinking_delta" && block?.type === "thinking") {
                            block.thinking += event.delta.thinking
                            eventStream.push({ type: "thinking_delta", contentIndex: idx, delta: event.delta.thinking, partial: output })

                        } else if ((event.delta as any).type === "signature_delta" && block?.type === "thinking") {
                            block.thinkingSignature = (block.thinkingSignature ?? "") + (event.delta as any).signature

                        } else if (event.delta.type === "input_json_delta" && block?.type === "toolCall") {
                            block.partialJson += event.delta.partial_json
                            try {
                                block.arguments = JSON.parse(block.partialJson)
                            }
                            catch {/*partial*/ }
                            eventStream.push({ type: "toolcall_delta", contentIndex: idx, delta: event.delta.partial_json, partial: output })
                        }
                    } else if (event.type === "content_block_stop") {
                        const idx = blocks.findIndex(b => b.index === event.index)
                        const block = blocks[idx]
                        if (!block) continue

                        delete (block as any).index
                        if (block.type === "toolCall") {
                            try { block.arguments = JSON.parse(block.partialJson) } catch { /* use last partial */ }
                            delete (block as any).partialJson
                            eventStream.push({ type: "toolcall_end", contentIndex: idx, toolCall: block, partial: output })
                        }

                    } else if (event.type === "message_delta") {
                        if (event.delta.stop_reason) {
                            output.stopReason = mapStopReason(event.delta.stop_reason)
                        }
                        if (event.usage?.output_tokens != null) {
                            output.usage.output = event.usage.output_tokens
                            output.usage.totalTokens = output.usage.input + output.usage.output
                        }
                    }

                }
                if (output.stopReason === "pending") {
                    throw new Error("Stream ended without a stop reason")
                }

                // Model prices are in dollars per million tokens.
                const { usage } = output
                const long = model.longPrompt && usage.input + usage.cacheRead + usage.cacheWrite > model.longPrompt.above
                const price = long ? model.longPrompt!.cost : model.cost
                usage.cost.input = usage.input * price.input / 1_000_000
                usage.cost.output = usage.output * price.output / 1_000_000
                usage.cost.cacheRead = usage.cacheRead * price.cacheRead / 1_000_000
                usage.cost.cacheWrite = usage.cacheWrite * price.cacheWrite / 1_000_000
                usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite

                eventStream.push({ type: "done", reason: output.stopReason as any, message: output })
                eventStream.end(output)
            } catch (error) {
                for (const block of output.content) {
                    delete (block as any).index
                    delete (block as any).partialJson
                }
                output.stopReason = options?.signal?.aborted ? "aborted" : "error"
                output.errorMessage = error instanceof Error ? error.message : String(error)
                eventStream.push({ type: "error", reason: output.stopReason as any, error: output })
                eventStream.end(output)
            }

            // We keep on calling agent loop till reaches "end turn"


        })()
    return eventStream

}