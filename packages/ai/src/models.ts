/** Every model Ty knows, and the function that streams from any of them. */
import { stream as anthropic } from "./api/anthropic-messages.js"
import { stream as openai } from "./api/openai-completions.js"
import { anthropicProvider } from "./providers/anthropic.js"
import type { Model, ModelCost, StreamFunction } from "./types.js"

const ENDPOINTS = {
    gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
    groq: "https://api.groq.com/openai/v1",
}

function compatible(
    provider: keyof typeof ENDPOINTS, id: string, name: string,
    contextWindow: number, maxTokens: number, cost: ModelCost,
): Model<"openai-completions"> {
    return {
        id, name, provider, contextWindow, maxTokens, cost,
        api: "openai-completions", baseUrl: ENDPOINTS[provider], reasoning: true, input: ["text"],
    }
}

const price = (input: number, output: number, cacheRead: number): ModelCost =>
    ({ input, output, cacheRead, cacheWrite: 0 })

// Prices are dollars per million tokens. Gemini 3.8 Flash is at its 2027 price.
const OTHERS = [
    compatible("gemini", "gemini-3.8-flash", "Gemini 3.8 Flash", 1_048_576, 16_000, price(1.5, 7.5, 0.15)),
    compatible("gemini", "gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite", 1_000_000, 16_000, price(0.3, 2.5, 0.03)),
    // A small default reply limit, to fit Groq's per-minute token limits.
    compatible("groq", "openai/gpt-oss-120b", "GPT-OSS 120B on Groq", 131_072, 4_096, price(0.33, 0.71, 0.17)),
    compatible("groq", "openai/gpt-oss-20b", "GPT-OSS 20B on Groq", 131_072, 4_096, price(0.17, 0.36, 0.17)),
]

export const allModels = (): Model[] => [...anthropicProvider().models, ...OTHERS]

/** A listed id, or "gemini:<id>" or "groq:<id>" for any other model of theirs. */
export function getModel(id: string): Model {
    const listed = allModels().find(m => m.id === id)
    if (listed) return listed
    const other = id.match(/^(gemini|groq):(.+)$/)
    if (other) {
        const provider = other[1] as keyof typeof ENDPOINTS
        // Price and size are unknown: cost shows as zero and the window is a cautious guess.
        return compatible(provider, other[2]!, `${other[2]} (${provider})`, 128_000, 4_096, price(0, 0, 0))
    }
    throw new Error(`Unknown model: ${id}. Use /model to list them, or gemini:<id> or groq:<id>.`)
}

export const streamModel: StreamFunction = (model, context, options) =>
    (model.api === "openai-completions" ? openai : anthropic)(model, context, options)
