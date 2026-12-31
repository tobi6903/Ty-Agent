/** Starting MCP servers, and /mcp. */
import { connect, isTrusted, loadServers, trust } from "../extensions/mcp.js"
import { clean } from "../ui/render.js"
import { bold, dim, yellow } from "../ui/theme.js"
import { cwd, tools, values } from "../app/state.js"
import { ask, discardTyped } from "../app/terminal.js"

const connected: { name: string; tools: string[]; close(): void }[] = []

/** Starts MCP servers. Those defined by the project are only started once you agree. */
export async function startMcp() {
    const { servers, problems } = loadServers(cwd)
    for (const problem of problems) console.log(yellow(clean(problem)))

    const chosen = []
    for (const entry of servers) {
        if (!isTrusted(cwd, entry)) {
            if (!process.stdin.isTTY || values.print !== undefined) {
                console.log(yellow(`MCP server "${clean(entry.name)}" from this project was not started: run Ty here without -p to allow it.`))
                continue
            }
            console.log(`\n${yellow("?")} ${bold(`This project wants to start the MCP server "${clean(entry.name)}":`)}`)
            console.log(dim(clean(JSON.stringify(entry.config, null, 2))))
            console.log("It runs outside the sandbox, with your access.")
            discardTyped()
            const answer = (await ask("Start it, now and next time? [y]es / [n]o: "))?.trim().toLowerCase()
            if (answer !== "y") continue
            trust(cwd, entry)
        }
        chosen.push(entry)
    }

    const results = await Promise.allSettled(chosen.map(entry => connect(entry, cwd)))
    for (const [i, result] of results.entries()) {
        const name = clean(chosen[i]!.name)
        if (result.status === "rejected") {
            console.log(yellow(`MCP server "${name}" failed: ${clean(String(result.reason?.message ?? result.reason))}`))
            continue
        }
        const added = result.value.tools.filter(t => !tools.some(other => other.name === t.name))
        tools.push(...added)
        connected.push({ name, tools: added.map(t => t.name), close: result.value.close })
        console.log(dim(`MCP ${name}: ${added.length} tool${added.length === 1 ? "" : "s"}`))
    }
}

export function listMcp() {
    if (connected.length === 0) return console.log("No MCP servers are running. Add them to ~/.ty-agent/mcp.json or .ty/mcp.json, then restart.")
    for (const server of connected) {
        console.log(bold(server.name))
        for (const name of server.tools) console.log(`  ${dim(clean(name))}`)
    }
}

export const stopMcp = () => connected.forEach(server => server.close())
