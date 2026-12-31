/** Standing instructions from AGENTS.md files: yours for every project, then the project's own. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { tyHome } from "../session/session.js"
import { isInside } from "../tools/tools.js"

const MAX = 20_000

export function loadInstructions(cwd: string): { text: string; files: string[] } {
    const candidates = [join(tyHome(), "AGENTS.md")]
    const project = join(cwd, "AGENTS.md")
    // A link that leads out of the project could send some other file to the model.
    if (isInside(cwd, project)) candidates.push(project)

    const files: string[] = []
    const parts: string[] = []
    for (const file of candidates) {
        let content: string
        try { content = readFileSync(file, "utf-8").trim() } catch { continue }
        if (!content) continue
        files.push(file)
        parts.push(`Instructions from ${file}:\n${content.slice(0, MAX)}`)
    }
    return { text: parts.join("\n\n"), files }
}
