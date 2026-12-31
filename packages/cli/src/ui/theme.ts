/** Colours, Markdown in replies and the spinner. */
export const fancy = !!process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== "dumb"

const paint = (code: string) => (s: string) => fancy ? `\x1b[${code}m${s}\x1b[0m` : s
export const dim = paint("2")
export const bold = paint("1")
export const red = paint("31")
export const green = paint("32")
export const yellow = paint("33")
export const cyan = paint("36")
export const accent = paint("1;35")

export function banner(model: string, cwd: string): string {
    return `\n${accent("◆ Ty-agent")}  ${dim(model)}\n  ${dim(cwd)}\n  ${dim("/ for commands · @ for files · ! to run a command")}`
}

function inline(line: string): string {
    return line.split(/(`[^`]+`)/).map((part, i) => i % 2
        ? cyan(part.slice(1, -1))
        : part.replace(/\*\*([^*]+)\*\*/g, (_, text) => bold(text))).join("")
}

/** Formats a reply as it streams in, a whole line at a time. Text must already be clean. */
export function markdown(write: (text: string) => void) {
    let buffer = ""
    let code = false
    const line = (text: string) => {
        if (!fancy) return text
        if (/^\s*```/.test(text)) {
            code = !code
            return dim(code ? `╭─ ${text.trim().slice(3)}` : "╰─")
        }
        if (code) return `${dim("│")} ${cyan(text)}`
        const heading = text.match(/^#{1,6}\s+(.*)/)
        if (heading) return accent(heading[1]!)
        return inline(text.replace(/^(\s*)[-*]\s+/, "$1• "))
    }
    return {
        push(text: string) {
            buffer += text
            const lines = buffer.split("\n")
            buffer = lines.pop()!
            for (const l of lines) write(line(l) + "\n")
        },
        end() {
            if (buffer) write(line(buffer) + "\n")
            buffer = ""
            code = false
        },
    }
}

export function spinner() {
    const frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
    let timer: NodeJS.Timeout | undefined
    return {
        start(label = "thinking") {
            if (!fancy || timer) return
            let i = 0
            timer = setInterval(() => process.stdout.write(`\r${accent(frames[i++ % frames.length]!)} ${dim(label)} `), 80)
        },
        stop() {
            if (!timer) return
            clearInterval(timer)
            timer = undefined
            process.stdout.write("\r\x1b[K")
        },
    }
}
