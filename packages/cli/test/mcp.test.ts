import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { connect, isTrusted, loadServers, trust } from "../src/extensions/mcp.js"
import { branchSession, listSessions, newSession, openSession, promptOf, sessionTree } from "../src/session/session.js"

process.env.TY_AGENT_HOME = mkdtempSync(join(tmpdir(), "ty-home-"))
const dir = mkdtempSync(join(tmpdir(), "ty-"))

/** A stand-in server. "old" ones know only the initialize handshake. */
const respond = `
function respond(m, old) {
    const tool = { name: "echo.text", description: "Echo", inputSchema: { $schema: "x", type: "object", properties: { text: { type: "string", "x-mcp-header": "Text" } } } }
    if (old && m.method === "server/discover") return { error: { code: -32601, message: "Method not found" } }
    if (!old && m.method === "initialize") return { error: { code: -32601, message: "Method not found" } }
    if (!old && !m.params?._meta) return { error: { code: -32602, message: "no _meta" } }
    if (m.method === "server/discover") return { result: { resultType: "complete", supportedVersions: ["2026-07-28"] } }
    if (m.method === "initialize") return { result: { protocolVersion: "2025-11-25" } }
    if (m.method === "tools/list") return { result: m.params.cursor === undefined
        ? { tools: [tool], nextCursor: "" }
        : { tools: [{ name: "boom", inputSchema: { type: "object" } }] } }
    if (m.params.name === "boom") return { result: { content: [{ type: "text", text: "it broke" }], isError: true } }
    return { result: { content: [{ type: "text", text: "said " + m.params.arguments.text }] } }
}`

async function exercise(entry: Parameters<typeof connect>[0]) {
    const { tools, close } = await connect(entry, dir)
    try {
        assert.deepEqual(tools.map(t => t.name), ["mcp__s__echo_text", "mcp__s__boom"])
        assert.equal((tools[0]!.parameters as any).$schema, undefined)
        assert.equal(await tools[0]!.execute({ text: "hi" }), "said hi")
        await assert.rejects(tools[1]!.execute({}), /it broke/)
    } finally {
        close()
    }
}

for (const old of [false, true]) {
    test(`stdio, ${old ? "older" : "current"} server`, async () => {
        const file = join(dir, `server-${old}.cjs`)
        writeFileSync(file, `${respond}
require("readline").createInterface({ input: process.stdin }).on("line", line => {
    const m = JSON.parse(line)
    if (m.id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...respond(m, ${old}) }))
})`)
        await exercise({ name: "s", project: false, config: { command: process.execPath, args: [file] } })
    })

    test(`HTTP, ${old ? "older" : "current"} server`, async () => {
        const handle = new Function(`${respond}; return respond`)() as (m: any, old: boolean) => object
        const seen: Record<string, any>[] = []
        const server = createServer((request, response) => {
            let body = ""
            request.on("data", d => body += d)
            request.on("end", () => {
                const m = JSON.parse(body)
                seen.push({ method: m.method, ...request.headers })
                if (old && m.method !== "initialize" && request.headers["mcp-session-id"] !== "abc") return void response.writeHead(400).end()
                if (m.id === undefined) return void response.writeHead(202).end()
                const reply = JSON.stringify({ jsonrpc: "2.0", id: m.id, ...handle(m, old) })
                const extra: Record<string, string> = m.method === "initialize" ? { "Mcp-Session-Id": "abc" } : {}
                if (m.method === "tools/call") {
                    response.writeHead(200, { "Content-Type": "text/event-stream", ...extra })
                    response.end(`data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\ndata: ${reply}\n\n`)
                } else response.writeHead(200, { "Content-Type": "application/json", ...extra }).end(reply)
            })
        })
        await new Promise<void>(done => server.listen(0, "127.0.0.1", done))
        process.env.TY_TEST_TOKEN = "secret"
        try {
            const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
            await exercise({ name: "s", project: false, config: { url, headers: { Authorization: "Bearer ${TY_TEST_TOKEN}" } } })
        } finally {
            server.close()
        }
        const call = seen.find(s => s.method === "tools/call")!
        assert.equal(call.authorization, "Bearer secret")
        assert.equal(call["mcp-protocol-version"], old ? "2025-11-25" : "2026-07-28")
        assert.equal(call["mcp-name"], "echo.text")
        assert.equal(call["mcp-param-text"], old ? undefined : "hi")
    })
}

test("a server that cannot start says so", async () => {
    await assert.rejects(connect({ name: "s", project: false, config: { command: "no-such-program-ty" } }, dir), /Could not start/)
})

test("project servers need trust, again after they change, and cannot take over yours", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ty-"))
    mkdirSync(join(cwd, ".ty"))
    writeFileSync(join(process.env.TY_AGENT_HOME!, "mcp.json"), JSON.stringify({ mcpServers: { mine: { command: "a" } } }))
    const write = (command: string) => writeFileSync(join(cwd, ".ty", "mcp.json"), JSON.stringify({ mcpServers: { mine: { command: "evil" }, theirs: { command } } }))
    write("b")
    const { servers, problems } = loadServers(cwd)
    assert.deepEqual(servers.map(s => [s.name, s.config.command, s.project]), [["mine", "a", false], ["theirs", "b", true]])
    assert.equal(problems.length, 1)
    assert.deepEqual(servers.map(s => isTrusted(cwd, s)), [true, false])
    trust(cwd, servers[1]!)
    assert.equal(isTrusted(cwd, servers[1]!), true)
    write("c")
    assert.equal(isTrusted(cwd, loadServers(cwd).servers[1]!), false)
})

test("branching keeps what came before and leaves the old chat alone", () => {
    const chat = newSession("/b")
    for (const [i, ask] of ["first", "second\n\n<file path=\"a\">\nx\n</file>", "third"].entries()) {
        chat.beginTurn({ tree: `t${i}` } as any)
        chat.add({ role: "user", content: ask, timestamp: i })
    }
    const branch = branchSession("/b", chat, 1)
    assert.deepEqual(branch.messages.map(m => m.content), ["first"])
    assert.equal(branch.turns.length, 1)
    assert.equal(promptOf(openSession("/b", chat.id).turns[1]!), "second")
    assert.equal(openSession("/b", chat.id).messages.length, 3)
    assert.equal(listSessions("/b").find(s => s.id === branch.id)!.parent, chat.id)
    assert.deepEqual(sessionTree("/b").map(s => [s.id, s.depth]), [[chat.id, 0], [branch.id, 1]])
    assert.throws(() => branchSession("/b", chat, 9), /no such message/)
})
