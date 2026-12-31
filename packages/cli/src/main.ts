/** Ty-agent: start up, then answer one line at a time. */
import { allModels, getModel } from "@ty-agent/ai"
import { expandPrompt } from "./extensions/commands.js"
import { formatReport } from "./proof/proof.js"
import { cloneSession, listSessions, newSession, openSession, type Session } from "./session/session.js"
import { formatStats, readRecords } from "./session/telemetry.js"
import { sandboxAvailable } from "./tools/sandbox.js"
import { HELP } from "./ui/help.js"
import { clean, replay, spent } from "./ui/render.js"
import { accent, banner, cyan, dim, yellow } from "./ui/theme.js"
import { branch, resume, sessions, tree, undo } from "./actions/history.js"
import { listMcp, startMcp, stopMcp } from "./actions/mcp.js"
import { raceCommand } from "./actions/race.js"
import { copyReply, details, exportChat, shell } from "./actions/share.js"
import { compact, instructions, run, send } from "./app/run.js"
import { app, cwd, sandbox, values } from "./app/state.js"
import { ask, choices, forgetFiles, menu, prompts, rl, skills } from "./app/terminal.js"

function start(): Session {
    if (values.resume) return openSession(cwd, values.resume)
    const latest = values.continue ? listSessions(cwd)[0] : undefined
    return latest ? openSession(cwd, latest.id) : newSession(cwd)
}

/** The key a model needs that you have not set, if any. Claude can also use a pi login. */
function missingKey(provider: string): string {
    if (provider === "gemini" && !process.env.GEMINI_API_KEY && !process.env.GOOGLE_API_KEY) return "needs GEMINI_API_KEY"
    if (provider === "groq" && !process.env.GROQ_API_KEY) return "needs GROQ_API_KEY"
    return ""
}

async function chooseModel() {
    const models = allModels()
    const current = models.findIndex(m => m.id === app.model.id)
    const picked = menu.pick(models.map((m, i) => ({
        label: m.id,
        help: [m.name, i === current ? "in use" : "", missingKey(m.provider)].filter(Boolean).join(" · "),
    })), current)
    if (!picked) {
        for (const m of models) console.log(`${m.id === app.model.id ? "*" : " "} ${m.id}  ${dim(m.name)}`)
        return
    }
    const index = await picked
    if (index === null) return console.log(dim(`Still using ${app.model.name}.`))
    const model = models[index]!
    app.model = model
    console.log(`Now using ${model.name}.`)
    const missing = missingKey(model.provider)
    if (missing) console.log(yellow(`It ${missing}: /exit, set it in your terminal, and start Ty again.`))
}

try {
    app.session = start()
} catch (error) {
    console.error((error as Error).message)
    process.exit(1)
}

console.log(banner(app.model.name, cwd))
if (!sandbox || !sandboxAvailable) console.log("⚠ No sandbox: approved commands can do anything your account can.")
if (instructions.files.length) console.log(dim(`Following ${instructions.files.join(", ")}`))
await startMcp()
if (values.print !== undefined) {
    const done = await run(app.session, values.print)
    rl.close()
    stopMcp()
    process.exit(done ? 0 : 1)
}
replay(app.session.messages)

while (true) {
    forgetFiles()
    menu.on()
    const line = await ask(`\n${accent("›")} `)
    menu.off()
    if (line === null) break
    const input = line.trim()
    if (!input) continue

    const [command, argument] = input.split(/\s+/)
    try {
        if (command === "/exit" || command === "/quit") break
        else if (command === "/help") {
            console.log(HELP)
            for (const c of choices.commands) console.log(`  ${cyan(`/${c.name}${c.args ? ` ${c.args}` : ""}`.padEnd(24))}${dim(clean(c.help))}`)
        } else if (input.startsWith("!")) await shell(app.session, input)
        else if (command === "/session") details(app.session)
        else if (command === "/name") {
            const name = input.slice(command.length).trim()
            if (name) app.session.rename(name.slice(0, 80))
            console.log(app.session.name ? `This chat is called "${clean(app.session.name)}".` : "Usage: /name <text>")
        } else if (command === "/clone") {
            if (app.session.messages.length === 0) console.log("Nothing to copy yet.")
            else {
                app.session = cloneSession(cwd, app.session)
                console.log(`Now in a copy: ${app.session.id}`)
            }
        } else if (command === "/copy") copyReply(app.session)
        else if (command === "/export") exportChat(app.session, input.slice(command.length).trim())
        else if (command === "/skills") {
            if (skills.length === 0) console.log("No skills. Add .ty/skills/<name>/SKILL.md to a project.")
            const picked = menu.pick(skills.map(s => ({ label: s.name, help: clean(s.description) })))
            if (picked) {
                const index = await picked
                // Put on the input line, so that you can add the task.
                if (index !== null) app.prefill = `/skill:${skills[index]!.name} `
            } else for (const s of skills) console.log(`  ${cyan(s.name.padEnd(22))}${dim(clean(s.description))}`)
        }
        else if (command === "/undo") await undo(app.session)
        else if (command === "/branch") await branch(argument)
        else if (command === "/tree") await tree()
        else if (command === "/mcp") listMcp()
        else if (command === "/proof") {
            if (argument && argument !== "on" && argument !== "off") console.log("Usage: /proof [on|off]")
            else {
                app.proofOn = argument ? argument === "on" : !app.proofOn
                console.log(app.proofOn ? "Proof of done is on: Ty agrees checks before changing files." : "Proof of done is off.")
            }
        }
        else if (command === "/stats") console.log(formatStats(readRecords()))
        else if (command === "/compact") {
            app.running = new AbortController()
            try {
                if (app.session.messages.length < 3) console.log("Nothing to summarize yet.")
                else {
                    const reply = await compact(app.session, app.running.signal)
                    if (reply) console.log(dim(spent([reply])!))
                }
            } finally {
                app.running = null
            }
        } else if (command === "/model") {
            if (argument) {
                app.model = getModel(argument)
                console.log(`Now using ${app.model.name}.`)
            } else await chooseModel()
        }
        else if (command === "/race") await raceCommand(app.session, input.slice(command.length).trim())
        else if (command === "/evidence") {
            const report = [...app.session.turns].reverse().find(t => t.report)?.report
            console.log(report ? clean(formatReport(report, true)) : "No evidence report yet.")
        }
        else if (command === "/new") {
            app.session = newSession(cwd)
            app.allowed.clear()
            console.log("New session.")
        } else if (command === "/sessions" || (command === "/resume" && !argument)) await sessions()
        else if (command === "/resume") resume(argument!)
        else if (/^\/[\w:-]+$/.test(command!)) {
            const rest = input.slice(command!.length).trim()
            const template = prompts.find(p => `/${p.name}` === command)
            const skill = skills.find(s => `/skill:${s.name}` === command)
            if (template) await send(app.session, expandPrompt(template.body, rest))
            else if (skill) await send(app.session, `Follow this skill (from ${skill.file}):\n\n${skill.body}${rest ? `\n\nTask: ${rest}` : ""}`)
            else console.log(`Unknown command: ${command}. Type / to see them.`)
        } else {
            await send(app.session, input)
        }
    } catch (error) {
        console.log(`✗ ${(error as Error).message}`)
    }
}

rl.close()
stopMcp()

