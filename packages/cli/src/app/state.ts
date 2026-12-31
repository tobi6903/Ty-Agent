/** The options Ty was started with, and what changes while it runs. */
import { realpathSync, statSync } from "node:fs"
import { parseArgs } from "node:util"
import { getModel } from "@ty-agent/ai"
import { createSnapshots, type Snapshot } from "../session/snapshots.js"
import { newSession, type Session } from "../session/session.js"
import { createTools } from "../tools/tools.js"
import { HELP } from "../ui/help.js"
import { clean } from "../ui/render.js"
import { dim } from "../ui/theme.js"

export const { values } = parseArgs({
    options: {
        dir: { type: "string" },
        print: { type: "string", short: "p" },
        "no-telemetry": { type: "boolean" },
        model: { type: "string", default: "claude-haiku-4-5-20251001" },
        continue: { type: "boolean", short: "c" },
        resume: { type: "string", short: "r" },
        yolo: { type: "boolean" },
        proof: { type: "boolean" },
        "no-proof": { type: "boolean" }, // now the default; still accepted
        "no-sandbox": { type: "boolean" },
        "compact-at": { type: "string" },
        help: { type: "boolean", short: "h" },
    },
})

if (values.help) {
    console.log(HELP)
    process.exit(0)
}

// npm runs scripts from the package root; INIT_CWD is where the user was.
const directory = values.dir ?? process.env.INIT_CWD ?? process.cwd()
if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    console.error(`There is no folder at "${directory}". Give --dir the path of your project.`)
    process.exit(1)
}

export const cwd = realpathSync(directory)

export const sandbox = !values["no-sandbox"]

export const tools = createTools(cwd, sandbox)

export const snapshots = createSnapshots(cwd)

function initialModel() {
    try {
        return getModel(values.model!)
    } catch (error) {
        console.error((error as Error).message)
        process.exit(1)
    }
}

export const app = {
    model: initialModel(),
    /** Off unless asked for: it costs about three times as much. */
    proofOn: !!values.proof && !values["no-proof"],
    session: newSession(cwd) as Session,
    /** Cancels what is running; null at the prompt. */
    running: null as AbortController | null,
    /** Put on the next input line, ready to edit. */
    prefill: "",
    /** Tools you answered "always" for. */
    allowed: new Set<string>(),
}

/** A failed snapshot must not stop the chat, but the user has to know. */
export async function snapshot(): Promise<Snapshot | undefined> {
    try {
        return await snapshots.take()
    } catch (error) {
        console.log(dim(`(no file snapshot, so /undo will not restore files: ${clean((error as Error).message)})`))
    }
}
