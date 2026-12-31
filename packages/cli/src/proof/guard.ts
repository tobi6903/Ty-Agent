/** Stops the model repeating what keeps failing, or pushing on after being told no. */
import type { AgentToolCall } from "@ty-agent/agent"

const MAX_REPEATS = 3
const MAX_DECLINES = 3

export class Guard {
    private failures = new Map<string, number>()
    private declines = 0

    private key(call: AgentToolCall) {
        return `${call.name} ${JSON.stringify(call.arguments)}`
    }

    blocks(call: AgentToolCall): string | undefined {
        if (this.declines >= MAX_DECLINES && call.name !== "read" && call.name !== "search") {
            return "Not run. The user has declined several times. Stop and ask them what they want."
        }
        if ((this.failures.get(this.key(call)) ?? 0) >= MAX_REPEATS) {
            return `Not run. This exact call has failed ${MAX_REPEATS} times. Find out why, try something different, or ask the user.`
        }
    }

    declined() {
        this.declines++
    }

    finished(call: AgentToolCall, failed: boolean) {
        // A change that works can make an earlier failure worth retrying.
        if (!failed && (call.name === "write" || call.name === "edit")) this.failures.clear()
        else if (failed) this.failures.set(this.key(call), (this.failures.get(this.key(call)) ?? 0) + 1)
    }
}
