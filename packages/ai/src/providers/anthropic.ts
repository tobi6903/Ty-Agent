import type { Model, Provider } from "../types.js";
import { stream } from "../api/anthropic-messages.js"

const ANTHROPIC_MODELS: Model<"anthropic-messages">[] = [
    {
        id: "claude-opus-5-6",
        name: "Claude Opus 5.6",
        api: "anthropic-messages",
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com",
        contextWindow: 1_000_000,
        maxTokens: 32_000,
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    },
    {
        id: "claude-sonnet-5-6",
        name: "Claude Sonnet 5.6",
        api: "anthropic-messages",
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com",
        contextWindow: 1_000_000,
        maxTokens: 16_000,
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
    },
    {
        id: "claude-haiku-5-5",
        name: "Claude Haiku 5.5",
        api: "anthropic-messages",
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com",
        contextWindow: 1_000_000,
        maxTokens: 16_000,
        reasoning: true,
        input: ["text", "image"],
        cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
        longPrompt: { above: 100_000, cost: { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 } },
    },
    {
        id: "claude-haiku-4-5-20251001",
        name: "Claude Haiku 4.5",
        api: "anthropic-messages",
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com",
        contextWindow: 200_000,
        maxTokens: 16_000,
        reasoning: false,
        input: ["text", "image"],
        cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
    },
]

export function anthropicProvider(): Provider<"anthropic-messages"> {
    return {
        id: "anthropic",
        name: "Anthropic",
        models: ANTHROPIC_MODELS,
        stream(model, context, options) {
            return stream(model, context, options)
        }
    }
}

export function getAnthropicModel(id: string): Model<"anthropic-messages"> {
    const model = ANTHROPIC_MODELS.find(m => m.id === id)
    if (!model) throw new Error(`Unknown Anthropic model: ${id}`)
    return model
}