/** The input line: suggestions, questions, and Ctrl+C. */
import { createInterface } from "node:readline"
import { allModels } from "@ty-agent/ai"
import { COMMANDS, complete, listFiles, loadPrompts, loadSkills, suggestions, type Choices } from "../extensions/commands.js"
import { listSessions, promptOf } from "../session/session.js"
import { suggestionMenu } from "../ui/menu.js"
import { spin } from "../ui/render.js"
import { app, cwd, values } from "./state.js"

// Lines are queued so that piped input is not lost between questions.
export const prompts = loadPrompts(cwd)

export const skills = loadSkills(cwd)

let files: string[] | undefined

export const choices: Choices = {
    commands: [
        ...COMMANDS,
        ...prompts.map(p => ({ name: p.name, help: p.description })),
        ...skills.map(s => ({ name: `skill:${s.name}`, help: s.description })),
    ],
    args(command) {
        if (command === "model") return allModels().map(m => ({ label: m.id, help: m.name }))
        if (command === "proof") return [{ label: "on" }, { label: "off" }]
        if (command === "resume") return listSessions(cwd).slice(0, 20).map(s => ({ label: s.id, help: s.title }))
        // Newest first, as that is what you most often go back to.
        if (command === "branch") return app.session.turns.map((t, i) => ({ label: String(i + 1), help: promptOf(t).replace(/\s+/g, " ") })).reverse()
        return []
    },
    files: () => files ??= listFiles(cwd),
}

export const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: process.stdin.isTTY && values.print === undefined,
    completer: (line: string) => complete(line, choices),
})

export const menu = suggestionMenu(rl, line => suggestions(line, choices))

const queued: string[] = []
let waiting: ((line: string | null) => void) | null = null
let closed = false

function deliver(line: string | null) {
    const resolve = waiting
    waiting = null
    resolve?.(line)
}

rl.on("line", line => waiting ? deliver(line) : queued.push(line))
rl.on("close", () => { closed = true; deliver(null) })

rl.on("SIGINT", () => {
    if (!app.running) return rl.close()
    app.running.abort()
    deliver(null)
})

export function ask(prompt: string): Promise<string | null> {
    spin.stop()
    if (queued.length > 0) return Promise.resolve(queued.shift()!)
    if (closed) return Promise.resolve(null)
    rl.setPrompt(prompt)
    rl.prompt()
    const answer = new Promise<string | null>(resolve => waiting = resolve)
    if (app.prefill) rl.write(app.prefill)
    app.prefill = ""
    return answer
}

/** Typing done earlier must not answer a question that comes now. */
export function discardTyped() {
    queued.length = 0
}

/** Files may have changed since the last prompt. */
export function forgetFiles() {
    files = undefined
}
