/** Slash commands, your own command and skill files, and @file mentions. */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import { tyHome } from "../session/session.js"
import { isInside } from "../tools/tools.js"
import type { Suggestion } from "../ui/menu.js"

export interface Command {
    name: string
    args?: string
    help: string
}

export const COMMANDS: Command[] = [
    { name: "help", help: "show commands and options" },
    { name: "model", args: "[id]", help: "list or switch models" },
    { name: "new", help: "start a new chat" },
    { name: "branch", args: "[number]", help: "go back to an earlier message" },
    { name: "tree", help: "show chats and their branches" },
    { name: "mcp", help: "list MCP servers and their tools" },
    { name: "sessions", help: "pick a saved chat to reopen" },
    { name: "resume", args: "[id]", help: "reopen a saved chat" },
    { name: "session", help: "details of this chat" },
    { name: "name", args: "<text>", help: "name this chat" },
    { name: "clone", help: "copy this chat and carry on in the copy" },
    { name: "copy", help: "copy the last reply" },
    { name: "export", args: "[file]", help: "save the chat as Markdown" },
    { name: "undo", help: "take back the last request, files included" },
    { name: "proof", args: "[on|off]", help: "agree success checks before changes" },
    { name: "evidence", help: "show the last proof report" },
    { name: "race", args: "[2|3] <task>", help: "try a task several ways and pick one" },
    { name: "compact", help: "summarize the chat to save room" },
    { name: "stats", help: "time, cost and outcomes" },
    { name: "skills", help: "list skills" },
    { name: "exit", help: "leave Ty" },
]

/** A prompt or skill kept in a Markdown file. */
export interface Resource {
    name: string
    description: string
    file: string
    body: string
}

/** Reads "---" front matter, if any. */
function parse(name: string, file: string, text: string): Resource {
    const front = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
    const field = (key: string) => front?.[1]?.match(new RegExp(`^${key}:\\s*(.+)$`, "m"))?.[1]?.trim().replace(/^["']|["']$/g, "")
    const body = text.slice(front?.[0].length ?? 0).trim()
    return {
        name: field("name") ?? name,
        description: (field("description") ?? body.split("\n")[0] ?? "").slice(0, 200),
        file,
        body,
    }
}

/**
 * Yours in ~/.ty-agent, then the project's in .ty, which win on equal names.
 * A project file that links out of the project is ignored.
 */
function load(cwd: string, folder: string, pick: (entry: string) => { name: string; path: string } | undefined): Resource[] {
    const found = new Map<string, Resource>()
    for (const [root, project] of [[join(tyHome(), folder), false], [join(cwd, ".ty", folder), true]] as const) {
        let entries: string[]
        try { entries = readdirSync(root).sort() } catch { continue }
        for (const entry of entries) {
            const item = pick(entry)
            if (!item) continue
            const file = join(root, item.path)
            if (project && !isInside(cwd, file)) continue
            try {
                const resource = parse(item.name, file, readFileSync(file, "utf-8"))
                if (/^[\w-]+$/.test(resource.name)) found.set(resource.name, resource)
            } catch { /* unreadable */ }
        }
    }
    return [...found.values()]
}

/** prompts/review.md becomes /review. */
export const loadPrompts = (cwd: string) =>
    load(cwd, "prompts", e => e.endsWith(".md") ? { name: e.slice(0, -3), path: e } : undefined)
        .filter(p => !COMMANDS.some(c => c.name === p.name))

/** skills/<name>/SKILL.md holds instructions the model reads when a task calls for them. */
export const loadSkills = (cwd: string) =>
    load(cwd, "skills", e => ({ name: e, path: join(e, "SKILL.md") }))

/** $1, $2… are single words; $@ is everything. Unused words are added at the end. */
export function expandPrompt(body: string, args: string): string {
    const words = args.split(/\s+/).filter(Boolean)
    if (!/\$(@|ARGUMENTS|\d)/.test(body)) return args ? `${body}\n\n${args}` : body
    return body.replace(/\$(@|ARGUMENTS|\d)/g, (_, key) => /\d/.test(key) ? words[Number(key) - 1] ?? "" : args)
}

/** Only names and descriptions go to the model up front; it reads the rest when needed. */
export function skillList(skills: Resource[]): string {
    if (skills.length === 0) return ""
    return "Skills: when a task matches one of these, read its file and follow it.\n"
        + skills.map(s => `- ${s.name}: ${s.description} (${s.file})`).join("\n")
}

const SKIPPED = new Set([".git", "node_modules", "dist", ".venv", "venv", "__pycache__"])

export function listFiles(cwd: string, limit = 2_000): string[] {
    const files: string[] = []
    const visit = (dir: string) => {
        let entries
        try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            if (files.length >= limit) return
            if (SKIPPED.has(e.name)) continue
            const path = join(dir, e.name)
            if (e.isDirectory()) visit(path)
            else if (e.isFile()) files.push(relative(cwd, path))
        }
    }
    visit(cwd)
    return files
}

const MAX_FILE = 30_000

/** Adds the content of each @file in the prompt. */
export function attachFiles(cwd: string, input: string): { text: string; attached: string[]; skipped: string[] } {
    const attached: string[] = []
    const skipped: string[] = []
    let text = input
    for (const [, mention] of input.matchAll(/(?:^|\s)@([^\s]+)/g)) {
        const path = mention!.replace(/[.,;:!?)]+$/, "")
        const full = join(cwd, path)
        if (attached.includes(path) || !statSync(full, { throwIfNoEntry: false })?.isFile()) continue
        if (!isInside(cwd, path)) {
            skipped.push(path)
            continue
        }
        const content = readFileSync(full, "utf-8")
        if (content.includes("\0")) {
            skipped.push(path)
            continue
        }
        attached.push(path)
        text += `\n\n<file path="${path}">\n${content.slice(0, MAX_FILE)}${content.length > MAX_FILE ? "\n[cut]" : ""}\n</file>`
    }
    return { text, attached, skipped }
}

export interface Choices {
    commands: Command[]
    /** Possible arguments of a command. */
    args(command: string): Omit<Suggestion, "complete">[]
    files(): string[]
}

/** Matches for what is being typed, each with the line it would complete to. */
export function suggestions(line: string, choices: Choices): Suggestion[] {
    const file = line.match(/(^|\s)@([^\s]*)$/)
    if (file) {
        const start = line.slice(0, line.length - file[2]!.length)
        const wanted = file[2]!.toLowerCase()
        return choices.files()
            .filter(f => f.toLowerCase().includes(wanted))
            .sort((a, b) => Number(!a.toLowerCase().startsWith(wanted)) - Number(!b.toLowerCase().startsWith(wanted)))
            .map(f => ({ label: `@${f}`, complete: start + f }))
    }
    if (!line.startsWith("/")) return []
    const [head, ...rest] = line.slice(1).split(" ")
    if (rest.length === 0) {
        return choices.commands.filter(c => c.name.startsWith(head!))
            .map(c => ({ label: `/${c.name}${c.args ? ` ${c.args}` : ""}`, help: c.help, complete: `/${c.name}` }))
    }
    if (rest.length > 1) return []
    return choices.args(head!).filter(a => a.label.startsWith(rest[0]!))
        .map(a => ({ ...a, complete: `/${head} ${a.label}` }))
}

/** For Tab: completes as far as all matches agree, without printing a list of its own. */
export function complete(line: string, choices: Choices): [string[], string] {
    const matches = suggestions(line, choices).map(s => s.complete)
    if (matches.length === 0) return [[], line]
    let common = matches[0]!
    for (const match of matches) while (!match.startsWith(common)) common = common.slice(0, -1)
    return [common.length > line.length ? [common] : [], line]
}
