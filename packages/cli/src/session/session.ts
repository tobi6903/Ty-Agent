import { appendFileSync, constants, copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { repairHistory } from "@ty-agent/agent"
import type { Message } from "@ty-agent/ai"
import type { Report } from "../proof/proof.js"
import type { Snapshot } from "./snapshots.js"

/** Everything one user prompt led to. */
export interface Turn {
    first?: Message
    before?: Snapshot
    /** Tree after the turn; missing if Ty was killed during it. */
    after?: string
    report?: Report
    /** Where the turn starts in the session file. */
    line: number
    /** The conversation as it was before this turn, to go back to. */
    context: Message[]
}

export interface Session {
    id: string
    file: string
    messages: Message[]
    add(message: Message): void
    name?: string
    rename(name: string): void
    turns: Turn[]
    beginTurn(before?: Snapshot): void
    endTurn(after: string): void
    addReport(report: Report): void
    /** Replaces the conversation with a summary of it. */
    compact(summary: Message): void
    /** Forgets the last turn. The file keeps it, marked as undone. */
    undo(): void
}

export function tyHome(): string {
    return process.env.TY_AGENT_HOME ?? join(homedir(), ".ty-agent")
}

/** One folder of sessions per project directory. */
function sessionDir(cwd: string): string {
    return join(tyHome(), "sessions", encodeURIComponent(cwd))
}

/** Removes the last turn and its messages. */
function dropTurn(messages: Message[], turns: Turn[]) {
    const turn = turns.pop()
    if (turn) messages.splice(0, messages.length, ...turn.context)
}

function parse(file: string): { messages: Message[]; turns: Turn[]; title: string; count: number; name?: string; parent?: string } {
    const messages: Message[] = []
    const turns: Turn[] = []
    let title = ""
    let count = 0
    let name: string | undefined
    let parent: string | undefined
    for (const [index, line] of readFileSync(file, "utf-8").split("\n").entries()) {
        try {
            const entry = JSON.parse(line)
            const turn = turns[turns.length - 1]
            if (entry.type === "message") {
                messages.push(entry.message)
                count++
                if (!title && typeof entry.message.content === "string") title = entry.message.content
                if (turn && !turn.first) turn.first = entry.message
            } else if (entry.type === "turn") turns.push({ before: entry.before, line: index, context: messages.slice() })
            else if (entry.type === "branch") parent = entry.from
            else if (entry.type === "name") name = entry.name
            else if (entry.type === "compact") messages.splice(0, messages.length, entry.message)
            else if (entry.type === "end" && turn) turn.after = entry.after
            else if (entry.type === "report" && turn) turn.report = entry.report
            else if (entry.type === "undo") dropTurn(messages, turns)
        } catch { /* blank, or cut short by a crash */ }
    }
    return { messages, turns, title, count, name, parent }
}

function session(dir: string, id: string, messages: Message[], turns: Turn[], name?: string): Session {
    const file = join(dir, `${id}.jsonl`)
    // The file is created by the first entry, so empty sessions leave nothing behind.
    function write(entry: object) {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        // The leading newline keeps a half-written line from swallowing this one.
        appendFileSync(file, "\n" + JSON.stringify(entry), { mode: 0o600 })
    }
    return {
        id,
        file,
        messages,
        turns,
        name,
        rename(name) {
            write({ type: "name", name })
            this.name = name
        },
        add(message) {
            write({ type: "message", message })
            messages.push(message)
            const turn = turns[turns.length - 1]
            if (turn && !turn.first) turn.first = message
        },
        beginTurn(before) {
            write({ type: "turn", before })
            // Line numbers are only known for turns read from the file.
            turns.push({ before, line: -1, context: messages.slice() })
        },
        endTurn(after) {
            write({ type: "end", after })
            turns[turns.length - 1]!.after = after
        },
        addReport(report) {
            write({ type: "report", report })
            const turn = turns[turns.length - 1]
            if (turn) turn.report = report
        },
        compact(summary) {
            write({ type: "compact", message: summary })
            messages.splice(0, messages.length, summary)
        },
        undo() {
            write({ type: "undo" })
            dropTurn(messages, turns)
        },
    }
}

export function newSession(cwd: string): Session {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-")
    return session(sessionDir(cwd), `${stamp}-${Math.random().toString(36).slice(2, 6)}`, [], [])
}

/** Newest first. */
export function listSessions(cwd: string): { id: string; title: string; count: number; parent?: string }[] {
    const dir = sessionDir(cwd)
    let files: string[]
    try {
        files = readdirSync(dir).filter(f => f.endsWith(".jsonl")).sort().reverse()
    } catch {
        return []
    }
    return files.map(f => {
        const { title, count, name, parent } = parse(join(dir, f))
        return { id: f.slice(0, -".jsonl".length), title: (name ?? title).replace(/\s+/g, " ").slice(0, 60), count, parent }
    })
}

export function openSession(cwd: string, id: string): Session {
    // Only ids from the list are accepted, so an id can never point elsewhere.
    if (!listSessions(cwd).some(s => s.id === id)) throw new Error(`No session "${id}" for this directory`)
    const dir = sessionDir(cwd)
    const saved = parse(join(dir, `${id}.jsonl`))
    return session(dir, id, repairHistory(saved.messages), saved.turns, saved.name)
}

/** A copy of a chat under a new id, so it can go two ways. */
export function cloneSession(cwd: string, source: Session): Session {
    const copy = newSession(cwd)
    mkdirSync(sessionDir(cwd), { recursive: true, mode: 0o700 })
    copyFileSync(source.file, copy.file, constants.COPYFILE_EXCL)
    return openSession(cwd, copy.id)
}

/** What you asked in a turn, without any attached files. */
export function promptOf(turn: Turn): string {
    const content = turn.first?.content
    return typeof content === "string" ? content.split("\n\n<file path=")[0]! : ""
}

/**
 * A new chat holding everything before turn number "index", so that you can ask
 * something else from there. The chat you came from is left as it is.
 */
export function branchSession(cwd: string, source: Session, index: number): Session {
    const turn = parse(source.file).turns[index]
    if (!turn) throw new Error("There is no such message")
    const branch = newSession(cwd)
    const lines = readFileSync(source.file, "utf-8").split("\n").slice(0, turn.line)
    lines.push(JSON.stringify({ type: "branch", from: source.id }))
    writeFileSync(branch.file, lines.join("\n"), { flag: "wx", mode: 0o600 })
    return openSession(cwd, branch.id)
}

/** Chats in the order to draw them as a tree: each followed by its branches. */
export function sessionTree(cwd: string) {
    const all = listSessions(cwd).reverse()
    const ids = new Set(all.map(s => s.id))
    const rows: ((typeof all)[number] & { depth: number })[] = []
    const visit = (parent: string | undefined, depth: number) => {
        for (const s of all) {
            if ((s.parent && ids.has(s.parent) ? s.parent : undefined) !== parent) continue
            rows.push({ ...s, title: s.title || "(nothing sent yet)", depth })
            visit(s.id, depth + 1)
        }
    }
    visit(undefined, 0)
    return rows
}
