/** /undo, /branch, and the lists of chats: /sessions, /resume and /tree. */
import { branchSession, listSessions, openSession, promptOf, sessionTree, type Session } from "../session/session.js"
import { clean, replay } from "../ui/render.js"
import { cyan, dim, green } from "../ui/theme.js"
import { app, cwd, snapshots } from "../app/state.js"
import { ask, discardTyped, menu } from "../app/terminal.js"
import { startedAt } from "./share.js"

export async function undo(session: Session) {
    const turn = session.turns.at(-1)
    if (!turn) return console.log("Nothing to undo.")
    const prompt = typeof turn.first?.content === "string" ? clean(turn.first.content) : ""

    const plan = turn.before && await snapshots.plan(turn.before, turn.after)
    const changes = plan ? plan.remove.length + plan.restore.length : 0

    console.log(`Undo: ${prompt.replace(/\s+/g, " ").slice(0, 70)}`)
    if (!plan) console.log("No file snapshot for this turn: only the chat will be undone.")
    for (const path of plan?.remove ?? []) console.log(`  delete   ${clean(path)}`)
    for (const path of plan?.restore ?? []) console.log(`  restore  ${clean(path)}`)
    for (const path of plan?.skipped ?? []) console.log(`  keep     ${clean(path)} (changed since, or was there before)`)

    if (plan && changes > 0) {
        if (!turn.after) console.log("This turn was cut off, so the list may include your own later edits.")
        if (process.stdin.isTTY) discardTyped()
        const answer = (await ask("Go ahead? [y]es / [n]o: "))?.trim().toLowerCase()
        if (answer !== "y") return console.log("Nothing changed.")
        await snapshots.apply(plan)
    }
    session.undo()
    console.log(`Undone. ${changes} file${changes === 1 ? "" : "s"} put back.`)
    // Offered again so it can be reworded.
    if (prompt) console.log(dim(`Your prompt was: ${prompt}`))
}

export async function branch(argument: string | undefined): Promise<void> {
    const turns = app.session.turns
    if (turns.length === 0) return console.log("Nothing to go back to yet.")
    if (!argument) {
        const picked = menu.pick(turns.map((turn, i) => ({ label: `${i + 1}  ${clean(promptOf(turn).replace(/\s+/g, " ")).slice(0, 80)}` })), turns.length - 1)
        if (picked) {
            const index = await picked
            return index === null ? console.log(dim("Staying here.")) : branch(String(index + 1))
        }
        for (const [i, turn] of turns.entries()) console.log(`  ${cyan(String(i + 1).padStart(3))}  ${clean(promptOf(turn).replace(/\s+/g, " ")).slice(0, 80)}`)
        return console.log(dim("/branch <number> starts a new chat from just before that message."))
    }
    const index = Number(argument) - 1
    const turn = turns[index]
    if (!turn) return console.log(`Give a number from 1 to ${turns.length}.`)

    const next = branchSession(cwd, app.session, index)

    // Files are only touched if you say so.
    const plan = turn.before && await snapshots.plan(turn.before, turns.at(-1)!.after)
    if (plan && plan.remove.length + plan.restore.length > 0 && process.stdin.isTTY) {
        for (const path of plan.remove) console.log(`  delete   ${clean(path)}`)
        for (const path of plan.restore) console.log(`  restore  ${clean(path)}`)
        for (const path of plan.skipped) console.log(`  keep     ${clean(path)} (changed since, or was there before)`)
        discardTyped()
        const answer = (await ask("Also put these files back to how they were then? [y]es / [n]o: "))?.trim().toLowerCase()
        if (answer === "y") await snapshots.apply(plan)
    }

    const from = app.session.id
    app.session = next
    app.allowed.clear()
    replay(app.session.messages)
    console.log(dim(`\nNew branch ${app.session.id}. The old chat is kept: /resume ${from}`))
    app.prefill = clean(promptOf(turn)).replace(/\s+/g, " ")
}

export function resume(id: string) {
    app.session = openSession(cwd, id)
    app.allowed.clear()
    replay(app.session.messages)
}

/** Lets you pick a chat with the arrows. False if this terminal cannot, so print it instead. */
async function pickChat(chats: { id: string; label: string; help: string }[]): Promise<boolean> {
    const current = chats.findIndex(c => c.id === app.session.id)
    const picked = menu.pick(chats.map(c => ({ label: c.label, help: c.id === app.session.id ? `← here · ${c.help}` : c.help })), current)
    if (!picked) return false
    const index = await picked
    const chat = index === null ? undefined : chats[index]
    if (!chat || chat.id === app.session.id) console.log(dim("Staying here."))
    else resume(chat.id)
    return true
}

const about = (s: { id: string; count: number }) => `${startedAt(s.id)} · ${s.count} messages`
const title = (text: string) => clean(text || "(nothing sent yet)")

export async function sessions() {
    const all = listSessions(cwd)
    if (all.length === 0) return console.log("No saved sessions.")
    if (await pickChat(all.map(s => ({ id: s.id, label: title(s.title), help: about(s) })))) return
    for (const s of all.slice(0, 20)) console.log(`${s.id}  ${dim(about(s))}  ${title(s.title)}`)
}

export async function tree() {
    const rows = sessionTree(cwd)
    if (rows.length === 0) return console.log("No saved sessions.")
    const indent = (depth: number) => `${"   ".repeat(depth)}${depth ? "└─ " : ""}`
    if (await pickChat(rows.map(s => ({ id: s.id, label: indent(s.depth) + title(s.title), help: about(s) })))) return
    for (const s of rows) {
        const here = s.id === app.session.id ? green(" ← here") : ""
        console.log(`${indent(s.depth)}${dim(s.id)}  ${title(s.title)}${here}`)
    }
}
