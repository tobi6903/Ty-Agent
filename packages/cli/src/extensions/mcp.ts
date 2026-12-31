/**
 * A small MCP client for tools: stdio and Streamable HTTP servers.
 * It speaks protocol 2026-07-28 and falls back to the older "initialize" handshake.
 */
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { AgentTool } from "@ty-agent/agent"
import { tyHome } from "../session/session.js"
import { isInside } from "../tools/tools.js"

const LATEST = "2026-07-28"
const HANDSHAKE = "2025-11-25"
const CLIENT = { name: "ty-agent", version: "0.1.0" }
/** Errors only a server of the latest kind sends. */
const MODERN_ERRORS = [-32022, -32021, -32020]
const MAX_OUTPUT = 30_000
const MAX_TOOLS = 100

export interface ServerConfig {
    command?: string
    args?: string[]
    env?: Record<string, string>
    url?: string
    headers?: Record<string, string>
}

export interface ServerEntry {
    name: string
    config: ServerConfig
    /** From the project folder, so not to be started without your say. */
    project: boolean
}

export class RpcError extends Error {
    constructor(message: string, readonly code?: number, readonly data?: any) {
        super(message)
    }
}

interface Options {
    signal?: AbortSignal
    timeout?: number
    headers?: Record<string, string>
}

interface Transport {
    request(method: string, params: Record<string, unknown>, options?: Options): Promise<any>
    notify(method: string): Promise<void>
    /** Set after a handshake, for HTTP headers. */
    version?: string
    close(): void
}

function unwrap(reply: any): any {
    if (reply?.error) throw new RpcError(String(reply.error.message ?? "MCP error"), reply.error.code, reply.error.data)
    return reply?.result ?? {}
}

/** ${NAME} takes its value from your environment. */
const expand = (values: Record<string, string> = {}) => Object.fromEntries(
    Object.entries(values).map(([k, v]) => [k, String(v).replace(/\$\{(\w+)\}/g, (_, name) => process.env[name] ?? "")]))

function stdio(config: ServerConfig, cwd: string): Transport {
    const env = { ...process.env }
    // Your model keys are not a server's business unless its "env" names them.
    for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GROQ_API_KEY"]) delete env[key]
    const child = spawn(config.command!, config.args ?? [], {
        cwd, env: { ...env, ...expand(config.env) }, stdio: ["pipe", "pipe", "pipe"], detached: true,
    })
    const pending = new Map<number, { done: (v: any) => void; fail: (e: Error) => void }>()
    let next = 0
    let buffer = ""
    let errors = ""
    let dead: Error | undefined

    const send = (message: object) => { child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n") }
    const stop = (error: Error) => {
        dead = error
        for (const p of pending.values()) p.fail(error)
        pending.clear()
    }
    const kill = () => { try { process.kill(-child.pid!, "SIGTERM") } catch { /* gone */ } }
    process.on("exit", kill)

    child.on("error", error => stop(new Error(`Could not start it: ${error.message}`)))
    child.on("close", code => {
        process.removeListener("exit", kill)
        stop(new Error(`The server stopped (exit ${code}). ${errors.trim().split("\n").pop() ?? ""}`.trim()))
    })
    child.stdin.on("error", () => { })
    child.stderr.on("data", data => errors = (errors + data).slice(-2_000))
    child.stdout.setEncoding("utf-8")
    child.stdout.on("data", (data: string) => {
        buffer += data
        if (buffer.length > 8_000_000) return kill()
        const lines = buffer.split("\n")
        buffer = lines.pop()!
        for (const line of lines) {
            let message: any
            try { message = JSON.parse(line) } catch { continue }
            if (message.method) {
                // Older servers may ask things of us; we offer nothing but ping.
                if (message.id !== undefined) send(message.method === "ping"
                    ? { id: message.id, result: {} }
                    : { id: message.id, error: { code: -32601, message: "Not supported" } })
                continue
            }
            const waiting = pending.get(message.id)
            if (!waiting) continue
            pending.delete(message.id)
            try { waiting.done(unwrap(message)) } catch (error) { waiting.fail(error as Error) }
        }
    })

    return {
        request(method, params, { signal, timeout = 60_000 } = {}) {
            if (dead) return Promise.reject(dead)
            if (signal?.aborted) return Promise.reject(new Error("Interrupted"))
            const id = ++next
            return new Promise((resolve, reject) => {
                const finish = () => {
                    clearTimeout(timer)
                    signal?.removeEventListener("abort", abort)
                }
                const give = (error: Error) => {
                    if (!pending.delete(id)) return
                    finish()
                    send({ method: "notifications/cancelled", params: { requestId: id } })
                    reject(error)
                }
                const abort = () => give(new Error("Interrupted"))
                const timer = setTimeout(() => give(new RpcError("No answer from the server in time")), timeout)
                signal?.addEventListener("abort", abort)
                pending.set(id, { done: v => { finish(); resolve(v) }, fail: e => { finish(); reject(e) } })
                send({ id, method, params })
            })
        },
        async notify(method) { send({ method }) },
        close() {
            child.stdin.end()
            kill()
        },
    }
}

/** The reply to one request, from a JSON body or an event stream. */
async function readReply(response: Response, id: number): Promise<any> {
    if (!response.headers.get("content-type")?.includes("text/event-stream")) return response.json()
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ""
    try {
        while (true) {
            const { done, value } = await reader.read()
            if (done) throw new Error("The server closed the stream without answering")
            buffer += value
            if (buffer.length > 8_000_000) throw new Error("The reply is too large")
            const events = buffer.split(/\r?\n\r?\n/)
            buffer = events.pop()!
            for (const event of events) {
                const data = event.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5).trimStart()).join("\n")
                if (!data) continue
                const message = JSON.parse(data)
                if (message.id === id && !message.method) return message
            }
        }
    } finally {
        reader.cancel().catch(() => { })
    }
}

/** Header values must be plain text; anything else travels as base64. */
const header = (value: string) => /^[\x20-\x7e]*$/.test(value) && value === value.trim()
    ? value
    : `=?base64?${Buffer.from(value).toString("base64")}?=`

function http(config: ServerConfig): Transport {
    let next = 0
    let session: string | null = null
    const transport: Transport = {
        async request(method, params, { signal, timeout = 60_000, headers = {} } = {}) {
            const id = ++next
            const response = await post({ id, method, params }, {
                "Mcp-Method": method,
                ...(typeof params.name === "string" ? { "Mcp-Name": header(params.name) } : {}),
                ...headers,
            }, AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]))
            session = response.headers.get("mcp-session-id") ?? session
            if (!response.ok) {
                const body = await response.json().catch(() => undefined)
                if (body?.error) return unwrap(body)
                throw new RpcError(`The server answered ${response.status} ${response.statusText}`, undefined, { status: response.status })
            }
            return unwrap(await readReply(response, id))
        },
        async notify(method) {
            const response = await post({ method }, {}, AbortSignal.timeout(10_000))
            await response.body?.cancel()
        },
        close() { },
    }
    function post(message: object, headers: Record<string, string>, signal: AbortSignal) {
        return fetch(config.url!, {
            method: "POST",
            signal,
            // A redirect would carry your headers somewhere you did not approve.
            redirect: "error",
            headers: {
                ...expand(config.headers),
                "Content-Type": "application/json",
                Accept: "application/json, text/event-stream",
                ...(transport.version ? { "MCP-Protocol-Version": transport.version } : {}),
                ...(session ? { "Mcp-Session-Id": session } : {}),
                ...headers,
            },
            body: JSON.stringify({ jsonrpc: "2.0", ...message }),
        })
    }
    return transport
}

const meta = {
    "io.modelcontextprotocol/protocolVersion": LATEST,
    "io.modelcontextprotocol/clientInfo": CLIENT,
    "io.modelcontextprotocol/clientCapabilities": {},
}

/** Finds out which kind of server this is. True means the latest. */
async function negotiate(transport: Transport): Promise<boolean> {
    transport.version = LATEST
    try {
        const found = await transport.request("server/discover", { _meta: meta }, { timeout: 10_000 })
        if (found.supportedVersions?.includes(LATEST)) return true
    } catch (error) {
        const { code, data } = error as RpcError
        if (!(error instanceof RpcError) || data?.status === 401 || data?.status === 403) throw error
        // A current server that wants something else cannot be served the old way either.
        if (code !== undefined && MODERN_ERRORS.includes(code) && !(code === -32022 && data?.supported?.some((v: string) => v < LATEST))) throw error
    }
    transport.version = undefined
    const reply = await transport.request("initialize", { protocolVersion: HANDSHAKE, capabilities: {}, clientInfo: CLIENT }, { timeout: 30_000 })
    transport.version = reply.protocolVersion
    await transport.notify("notifications/initialized")
    return false
}

interface RemoteTool {
    name: string
    description?: string
    inputSchema?: Record<string, any>
}

function contentText(result: any): string {
    const parts = (Array.isArray(result.content) ? result.content : []).map((c: any) => {
        if (c.type === "text") return String(c.text)
        if (c.type === "resource_link") return `[link: ${c.uri}]`
        if (c.type === "resource") return String(c.resource?.text ?? `[resource: ${c.resource?.uri}]`)
        return `[${c.type}${c.mimeType ? ` ${c.mimeType}` : ""}: not shown]`
    })
    const text = parts.join("\n") || (result.structuredContent !== undefined ? JSON.stringify(result.structuredContent) : "(no output)")
    return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n[cut]` : text
}

/** Some servers want chosen arguments repeated as HTTP headers. */
function paramHeaders(tool: RemoteTool, args: Record<string, any>): Record<string, string> {
    const headers: Record<string, string> = {}
    for (const [key, schema] of Object.entries<any>(tool.inputSchema?.properties ?? {})) {
        const name = schema?.["x-mcp-header"]
        if (typeof name === "string" && /^[\w-]+$/.test(name) && args[key] != null) headers[`Mcp-Param-${name}`] = header(String(args[key]))
    }
    return headers
}

export async function connect(entry: ServerEntry, cwd: string): Promise<{ tools: AgentTool[]; close(): void }> {
    const { config, name } = entry
    if (!config.command && !config.url) throw new Error(`It needs a "command" or a "url"`)
    const transport = config.url ? http(config) : stdio(config, cwd)
    try {
        const modern = await negotiate(transport)
        const params = (more: Record<string, unknown>) => modern ? { ...more, _meta: meta } : more

        const remote: RemoteTool[] = []
        let cursor: string | undefined
        for (let page = 0; page < 20; page++) {
            const result = await transport.request("tools/list", params(cursor === undefined ? {} : { cursor }))
            remote.push(...(result.tools ?? []))
            cursor = result.nextCursor
            if (cursor === undefined || cursor === null) break
        }

        const tools = remote.slice(0, MAX_TOOLS).map((tool): AgentTool => {
            const { $schema, ...schema } = tool.inputSchema ?? {}
            return {
                name: `mcp__${name}__${tool.name}`.replace(/[^\w-]/g, "_").slice(0, 64),
                description: String(tool.description ?? tool.name).slice(0, 2_000),
                parameters: { ...schema, type: "object" },
                executionMode: "sequential",
                async execute(args, signal) {
                    const result = await transport.request("tools/call", params({ name: tool.name, arguments: args }),
                        { signal, timeout: 300_000, headers: modern ? paramHeaders(tool, args) : {} })
                    if (result.resultType && result.resultType !== "complete") {
                        throw new Error("The server asked for more input, which Ty cannot give")
                    }
                    if (result.isError) throw new Error(contentText(result))
                    return contentText(result)
                },
            }
        })
        return { tools, close: () => transport.close() }
    } catch (error) {
        transport.close()
        throw error
    }
}

/** Yours from ~/.ty-agent/mcp.json and the project's from .ty/mcp.json. */
export function loadServers(cwd: string): { servers: ServerEntry[]; problems: string[] } {
    const servers = new Map<string, ServerEntry>()
    const problems: string[] = []
    for (const [file, project] of [[join(tyHome(), "mcp.json"), false], [join(cwd, ".ty", "mcp.json"), true]] as const) {
        let content: string
        try { content = readFileSync(file, "utf-8") } catch { continue }
        if (project && !isInside(cwd, file)) continue
        try {
            for (const [name, config] of Object.entries(JSON.parse(content).mcpServers ?? {})) {
                if (!config || typeof config !== "object") continue
                if (servers.has(name)) problems.push(`"${name}" in this project is ignored: you already have a server of that name.`)
                else servers.set(name, { name, config: config as ServerConfig, project })
            }
        } catch (error) {
            problems.push(`${file} is not valid JSON: ${(error as Error).message}`)
        }
    }
    return { servers: [...servers.values()], problems }
}

const trustFile = () => join(tyHome(), "trusted-mcp.json")
/** Changes if the server is defined differently, so that you are asked again. */
const fingerprint = (cwd: string, entry: ServerEntry) =>
    createHash("sha256").update(JSON.stringify([cwd, entry.name, entry.config])).digest("hex")

function trusted(): string[] {
    try { return JSON.parse(readFileSync(trustFile(), "utf-8")) } catch { return [] }
}

export const isTrusted = (cwd: string, entry: ServerEntry) => !entry.project || trusted().includes(fingerprint(cwd, entry))

export function trust(cwd: string, entry: ServerEntry) {
    mkdirSync(tyHome(), { recursive: true, mode: 0o700 })
    writeFileSync(trustFile(), JSON.stringify([...trusted(), fingerprint(cwd, entry)]), { mode: 0o600 })
}
