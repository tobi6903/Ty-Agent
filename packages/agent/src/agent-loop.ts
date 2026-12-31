import type {
    AgentConfig,
    AgentEvent,
    AgentTool,
    AgentToolCall,
    AgentToolResult
} from "./types.js"

import type {
    AssistantMessage,
    AssistantMessageEvent,
    Context,
    Message,
    TextContent,
    ToolCall,
    ToolResultMessage,
} from "@ty-agent/ai"

type Emit = (event: AgentEvent) => void


function buildContext(
    messages: Message[],
    config: AgentConfig
): Context {
    return {
        systemPrompt: config.systemPrompt,
        messages,
        tools: config.tools?.map(t => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters
        }))
    }
}

async function executeTool(
    toolCall: AgentToolCall,
    tools: AgentTool[],
    config: AgentConfig,
): Promise<AgentToolResult> {
    const tool = tools.find(t => t.name === toolCall.name)

    if (!tool) {
        return {
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            content: `Tool "${toolCall.name}" not found`,
            isError: true,
        }
    }

    try {
        config.signal?.throwIfAborted()
        const verdict = config.approve ? await config.approve(toolCall) : true
        config.signal?.throwIfAborted()
        if (verdict !== true) throw new Error(verdict || "The user declined this tool call.")
        const content = await tool.execute(toolCall.arguments, config.signal)
        return { toolCallId: toolCall.id, toolName: toolCall.name, content, isError: false }
    } catch (err) {
        return {
            toolCallId: toolCall.id,
            toolName: toolCall.name,
            content: err instanceof Error ? err.message : String(err),
            isError: true,
        }
    }
}

async function executeToolCalls(
    toolCalls: AgentToolCall[],
    config: AgentConfig,
    emit: Emit,
): Promise<ToolResultMessage[]> {
    const tools = config.tools ?? []

    const hasSequential = toolCalls.some(tc => {
        const tool = tools.find(t => t.name === tc.name)
        return tool?.executionMode === "sequential"
    })

    for (const tc of toolCalls) {
        emit({ type: "tool_start", toolCall: tc })
    }

    let results: AgentToolResult[]

    if (hasSequential) {
        results = []
        for (const tc of toolCalls) {
            const result = await executeTool(tc, tools, config)
            emit({ type: "tool_end", toolCall: tc, result })
            results.push(result)
        }
    } else {
        results = await Promise.all(
            toolCalls.map(async tc => {
                const result = await executeTool(tc, tools, config)
                emit({ type: "tool_end", toolCall: tc, result })
                return result
            })
        )
    }

    return results.map(toResultMessage)
}


function toResultMessage(r: AgentToolResult): ToolResultMessage {
    return {
        role: "toolResult",
        toolCallId: r.toolCallId,
        toolName: r.toolName,
        content: [{ type: "text", text: r.content }],
        isError: r.isError,
        timestamp: Date.now(),
    }
}

/**
 * The API rejects a history in which a tool call has no result, which happens
 * if the process dies while a tool is running. Fills in the missing results.
 */
export function repairHistory(messages: Message[]): Message[] {
    const answered = new Set(messages.flatMap(m => m.role === "toolResult" ? [m.toolCallId] : []))
    const repaired: Message[] = []
    let missing: ToolResultMessage[] = []

    for (const message of messages) {
        if (message.role !== "toolResult") {
            repaired.push(...missing)
            missing = []
        }
        repaired.push(message)
        if (message.role !== "assistant") continue
        for (const c of message.content) {
            if (c.type !== "toolCall" || answered.has(c.id)) continue
            missing.push(toResultMessage({
                toolCallId: c.id,
                toolName: c.name,
                content: "Interrupted before a result was recorded. The tool may or may not have run.",
                isError: true,
            }))
        }
    }
    return [...repaired, ...missing]
}

/**
 * Runs the model and its tools until it stops. `history` must end with the new
 * user message; it is not modified. Returns the messages added by this run,
 * and emits a "message" event for each one as soon as it is complete.
 */
export async function agentLoop(
    history: Message[],
    config: AgentConfig,
    streamFn: (model: any, context: Context, options?: any) =>
        AsyncIterable<AssistantMessageEvent>,
    emit: Emit
): Promise<Message[]> {

    let messages: Message[] = [...history]
    const added: Message[] = []
    const maxTurns = config.maxTurns ?? 50

    function append(message: Message) {
        messages.push(message)
        added.push(message)
        emit({ type: "message", message })
    }

    function finish(error?: string): Message[] {
        if (error) emit({ type: "error", error })
        emit({ type: "agent_end", messages: added.filter(m => m.role === "assistant") })
        return added
    }

    emit({ type: "agent_start" })

    for (let turn = 0; turn < maxTurns; turn++) {
        if (config.signal?.aborted) return finish("Interrupted")
        const replaced = await config.prepare?.(messages)
        if (replaced) messages = [...replaced]
        emit({ type: "turn_start" })

        const eventStream = streamFn(config.model, buildContext(messages, config), {
            maxTokens: config.maxTokens,
            signal: config.signal
        })

        let assistantMessage: AssistantMessage | null = null

        for await (const event of eventStream) {
            if (event.type === "start") {
                assistantMessage = event.partial
                emit({ type: "message_start", message: assistantMessage })
            } else if (event.type === "done") {
                assistantMessage = event.message
            } else if (event.type === "error") {
                // Partial replies are not kept: they may hold half-written tool calls.
                return finish(event.error.errorMessage ?? "Unknown error")
            } else {
                assistantMessage = event.partial
                emit({ type: "message_update", event, message: assistantMessage })
            }
        }
        if (!assistantMessage) return finish("The model returned nothing")

        append(assistantMessage)
        emit({ type: "turn_end", message: assistantMessage })

        const toolCalls = assistantMessage.content.filter(c => c.type === "toolCall")

        if (assistantMessage.stopReason !== "toolUse") {
            // Every tool call needs a result, even one cut off by the token limit.
            for (const c of toolCalls) {
                append(toResultMessage({
                    toolCallId: c.id, toolName: c.name,
                    content: "Not run: the reply was cut off.", isError: true,
                }))
            }
            return finish(assistantMessage.stopReason === "length"
                ? "Reply cut off at the output token limit" : undefined)
        }
        if (toolCalls.length === 0) return finish()

        for (const result of await executeToolCalls(toolCalls, config, emit)) {
            append(result)
        }
    }

    return finish(`Stopped after ${maxTurns} turns`)
}
