/** Asking before a tool runs. */
import type { AgentToolCall } from "@ty-agent/agent"
import type { Guard } from "../proof/guard.js"
import { describeChecks, type Proof } from "../proof/proof.js"
import { isDestructive, needsApproval } from "../tools/tools.js"
import { clean, describe, preview, PREVIEW } from "../ui/render.js"
import { bold, dim, green, red, yellow } from "../ui/theme.js"
import { app, cwd, values } from "./state.js"
import { ask, discardTyped } from "./terminal.js"

export async function approve(call: AgentToolCall, proof?: Proof, guard?: Guard): Promise<boolean | string> {
    const stuck = guard?.blocks(call)
    if (stuck) return stuck
    const blocked = proof?.blocks(call)
    if (blocked) return blocked
    if (call.name === "contract") {
        const ok = await confirmContract(call)
        if (!ok) {
            proof?.decline()
            guard?.declined()
        }
        return ok || "The user declined these checks. Ask what would convince them, or propose others."
    }
    if (values.yolo || !needsApproval(cwd, call) || app.allowed.has(call.name)) return true
    if (!process.stdin.isTTY) return false // nobody to ask

    discardTyped() // typing done earlier must not answer this question
    const { old_text, new_text, content } = call.arguments
    console.log(`\n${yellow("?")} ${bold(clean(describe(call)))}`)
    const mark = (sign: string, value: unknown) => preview(String(value)).split("\n").map(l => `${sign} ${l}`).join("\n")
    if (call.name === "bash" && isDestructive(String(call.arguments.command))) console.log("⚠ This looks like it deletes or overwrites things.")
    if (call.name === "edit") console.log(`${red(clean(mark("-", old_text)))}\n${green(clean(mark("+", new_text)))}`)
    if (call.name === "write") console.log(dim(clean(preview(String(content)))))
    if (call.name.startsWith("mcp__") && Object.keys(call.arguments).length) console.log(dim(clean(preview(JSON.stringify(call.arguments, null, 2)))))

    let answer: string | undefined
    while (true) {
        const long = String(content ?? old_text ?? "").split("\n").length > PREVIEW || String(new_text ?? "").split("\n").length > PREVIEW
        answer = (await ask(`Allow? [y]es / [n]o / [a]lways for ${call.name}${long ? " / [v]iew all" : ""}: `))?.trim().toLowerCase()
        if (answer !== "v" || !long) break
        console.log(clean(call.name === "edit" ? `--- old\n${old_text}\n+++ new\n${new_text}` : String(content)))
    }
    if (answer === "a") app.allowed.add(call.name)
    if (answer !== "a" && answer !== "y") guard?.declined()
    return answer === "a" || answer === "y"
}

/** Always asked one by one: a contract holds commands that Ty will run itself. */
async function confirmContract(call: AgentToolCall): Promise<boolean> {
    console.log(`\n${yellow("?")} ${bold(clean(describe(call)))}`)
    // Checks run several times unattended, so a destructive one is asked about even with --yolo.
    const risky = isDestructive(describeChecks(call.arguments))
    if (risky) console.log("⚠ A check looks like it deletes or overwrites things. Read it carefully.")
    if (values.yolo && !risky) return true
    if (!process.stdin.isTTY) return false
    discardTyped()
    const answer = (await ask("Ty will run these before and after. Accept? [y]es / [n]o: "))?.trim().toLowerCase()
    return answer === "y"
}
