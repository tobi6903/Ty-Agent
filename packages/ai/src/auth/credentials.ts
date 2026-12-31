import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

// interface ClaudeCredentials {
//     claudeAiOauth?: {
//         accessToken: string
//         refreshToken: string
//         expiresAt: number
//         refreshTokenExpiresAt: number
//     }
// }

interface ClaudeCredentials {
    anthropic?: {
        access: string
        refresh: string
        expires: number
        // refreshTokenExpiresAt: number
    }
}

export function readClaudeOAuthToken(): string | undefined {
    const paths = [
        // .pi/agent/auth.json
        join(homedir(), ".pi", "agent","auth.json"),
        // join(homedir(), ".claude", ".credentials.json"),  // native Linux / WSL
    ]

    for (const path of paths) {
        try {
            const raw = readFileSync(path, "utf-8")
            const creds: ClaudeCredentials = JSON.parse(raw)
            const token = creds.anthropic?.access
            if (!token) continue

            // Check if token is expired
            const expiresAt = creds.anthropic?.expires ?? 0
            if (Date.now() >= expiresAt) {
                console.warn("The login in ~/.pi/agent/auth.json has expired. Open pi to refresh it.")
                return undefined
            }

            return token
        } catch {
            continue
        }
    }
    return undefined
}

export function isOAuthToken(token: string): boolean {
    return token.includes("sk-ant-oat")
}