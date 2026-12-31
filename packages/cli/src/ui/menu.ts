/** The list of suggestions under the input line. */
import type { Interface } from "node:readline"
import { accent, cyan, dim, fancy } from "./theme.js"

export interface Suggestion {
    label: string
    help?: string
    /** The input line this suggestion would give. */
    complete: string
}

const SHOWN = 8

/**
 * Lists matches under the input line while it is being typed. Up and down choose one,
 * Enter takes it, Tab only fills it in and Esc closes the list.
 */
export function suggestionMenu(rl: Interface, suggest: (line: string) => Suggestion[]) {
    let active = false
    let selected = 0
    let moved = false
    let dismissed = false
    /** Up and down belong to the history until something is typed again. */
    let browsing = false
    /** Set while a list opened by "pick" has the keyboard. */
    let picking: ((key: { name?: string; ctrl?: boolean }) => void) | null = null
    const out = process.stdout

    const matches = () => !active || dismissed || browsing || rl.line.length >= (out.columns || 80) - 4
        ? [] // A wrapped line would put the menu in the middle of the input.
        : suggest(rl.line)

    const below = (rows: string[]) => {
        const position = rl.getCursorPos()
        out.write(`\r\n\x1b[J${rows.join("\r\n")}`)
        out.moveCursor(0, -Math.max(1, rows.length))
        out.cursorTo(position.cols)
    }

    const draw = () => {
        if (!active) return
        const width = out.columns || 80
        const all = matches()
        const first = Math.max(0, selected - SHOWN + 1)
        const listed = all.slice(first, first + SHOWN)
        // Wide enough for the longest label, so that it never runs into its description.
        const column = Math.min(width - 4, Math.max(22, ...listed.map(m => m.label.length + 2)))
        const rows = listed.map((m, i) => {
            const chosen = first + i === selected
            const label = m.label.slice(0, column).padEnd(column)
            return `${chosen ? accent("▸") : " "} ${chosen ? accent(label) : cyan(label)}${dim((m.help ?? "").slice(0, Math.max(0, width - column - 4)))}`
        })
        if (all.length > SHOWN) rows.push(dim(`  ${selected + 1} of ${all.length} · ↑↓ for more`))
        below(rows)
    }

    /** Puts a suggestion on the input line; one that needs more typing gets a space. */
    const take = (choice: Suggestion) => {
        const more = choice.label.includes("<") || choice.label.startsWith("@")
        rl.write(null, { ctrl: true, name: "e" })
        rl.write(null, { ctrl: true, name: "u" })
        rl.write(choice.complete + (more ? " " : ""))
        selected = 0
        moved = false
        return more
    }

    if (fancy && process.stdin.isTTY) {
        // Taken over, so that keys used by the menu never reach readline.
        const readline = process.stdin.rawListeners("keypress") as ((...args: any[]) => void)[]
        process.stdin.removeAllListeners("keypress")
        process.stdin.on("keypress", (text, key) => {
            const forward = () => readline.forEach(listener => listener.call(process.stdin, text, key))
            if (picking) return picking(key ?? {})
            if (!active) return forward()
            const name = key?.name
            const all = matches()

            if ((name === "up" || name === "down") && all.length > 0) {
                selected = (selected + (name === "up" ? -1 : 1) + all.length) % all.length
                moved = true
                return draw()
            }
            if (name === "escape") {
                dismissed = true
                return draw()
            }
            if (name === "tab" && all.length > 0) {
                take(all[selected]!)
                return draw()
            }
            const enter = name === "return" || name === "enter"
            if (enter && all.length > 0) {
                // Without a choice made, a line that is already complete is sent as typed.
                const asTyped = !moved && (rl.line.endsWith(" ") || all.some(m => m.complete === rl.line))
                if (!asTyped && take(all[selected]!)) return draw()
            }
            // Cleared at once, before anything else is printed over the menu.
            if (enter || (key?.ctrl && name === "c")) {
                below([])
                active = false
                return forward()
            }
            browsing = name === "up" || name === "down"
            dismissed = false
            selected = 0
            moved = false
            forward()
            draw()
        })
    }

    /**
     * A list to choose from: up and down move, Enter takes, Esc or Ctrl+C leaves.
     * Gives undefined without a terminal that can draw it.
     */
    const pick = (items: { label: string; help?: string }[], current = 0): Promise<number | null> | undefined => {
        if (!fancy || !process.stdin.isTTY || items.length === 0) return
        let index = Math.max(0, current)
        let drawn = 0
        const wipe = () => {
            if (drawn) out.moveCursor(0, -drawn)
            out.cursorTo(0)
            out.write("\x1b[J")
            drawn = 0
        }
        const show = () => {
            wipe()
            const width = out.columns || 80
            const size = Math.max(3, Math.min(items.length, (out.rows || 24) - 4))
            const first = Math.max(0, Math.min(index - size + 1, items.length - size))
            const column = Math.min(width - 4, Math.max(...items.map(i => i.label.length + 2)))
            const rows = items.slice(first, first + size).map((item, i) => {
                const chosen = first + i === index
                const label = item.label.slice(0, column).padEnd(column)
                return `${chosen ? accent("▸") : " "} ${chosen ? accent(label) : cyan(label)}${dim((item.help ?? "").slice(0, Math.max(0, width - column - 4)))}`
            })
            const place = items.length > size ? `${index + 1} of ${items.length} · ` : ""
            rows.push(dim(`  ${place}↑↓ move · Enter choose · Esc cancel`.slice(0, width - 1)))
            out.write(rows.join("\r\n") + "\r\n")
            drawn = rows.length
        }
        show()
        return new Promise(resolve => {
            const done = (result: number | null) => {
                picking = null
                wipe()
                resolve(result)
            }
            picking = key => {
                if (key.name === "return" || key.name === "enter") return done(index)
                if (key.name === "escape" || (key.ctrl && key.name === "c")) return done(null)
                if (key.name !== "up" && key.name !== "down") return
                index = (index + (key.name === "up" ? -1 : 1) + items.length) % items.length
                show()
            }
        })
    }

    return {
        pick,
        on() {
            active = true
            selected = 0
            moved = dismissed = browsing = false
        },
        off() { active = false },
    }
}
