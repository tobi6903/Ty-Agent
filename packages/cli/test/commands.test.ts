import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { attachFiles, COMMANDS, complete, expandPrompt, listFiles, loadPrompts, loadSkills, suggestions, type Choices } from "../src/extensions/commands.js"
import { cloneSession, listSessions, newSession, openSession } from "../src/session/session.js"
import { markdown } from "../src/ui/theme.js"

process.env.TY_AGENT_HOME = mkdtempSync(join(tmpdir(), "ty-home-"))

function project(files: Record<string, string>) {
    const cwd = mkdtempSync(join(tmpdir(), "ty-"))
    for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(cwd, path)), { recursive: true })
        writeFileSync(join(cwd, path), content)
    }
    return cwd
}

const choices: Choices = {
    commands: COMMANDS,
    args: c => c === "proof" ? [{ label: "on" }, { label: "off" }] : [],
    files: () => ["src/main.ts", "README.md"],
}
const labels = (line: string) => suggestions(line, choices).map(s => s.label.split(" ")[0])

test("typing narrows the suggestions, for commands, arguments and files", () => {
    assert.deepEqual(labels("/m"), ["/model", "/mcp"])
    assert.deepEqual(labels("/s"), ["/sessions", "/session", "/stats", "/skills"])
    assert.deepEqual(labels("/proof o"), ["on", "off"])
    assert.deepEqual(labels("look at @mai"), ["@src/main.ts"])
    assert.deepEqual(labels("plain text"), [])
})

test("Tab completes only as far as the matches agree", () => {
    assert.deepEqual(complete("/mo", choices), [["/model"], "/mo"])
    assert.deepEqual(complete("/se", choices), [["/session"], "/se"])
    assert.deepEqual(complete("/s", choices), [[], "/s"])
    assert.deepEqual(complete("see @READ", choices), [["see @README.md"], "see @READ"])
})

test("own commands and skills load, and links leading out are ignored", () => {
    const outside = project({ "secret.md": "SECRET" })
    const cwd = project({
        ".ty/prompts/review.md": "---\ndescription: Review a file\n---\nReview $1 for $@.",
        ".ty/prompts/help.md": "cannot replace a built-in",
        ".ty/skills/deploy/SKILL.md": "---\nname: deploy\ndescription: \"How to deploy\"\n---\nSteps.",
    })
    symlinkSync(join(outside, "secret.md"), join(cwd, ".ty/prompts/leak.md"))
    assert.deepEqual(loadPrompts(cwd).map(p => [p.name, p.description]), [["review", "Review a file"]])
    assert.deepEqual(loadSkills(cwd).map(s => [s.name, s.description, s.body]), [["deploy", "How to deploy", "Steps."]])
    assert.equal(expandPrompt("Review $1 for $@.", "a.ts bugs"), "Review a.ts for a.ts bugs.")
    assert.equal(expandPrompt("Do it.", "now"), "Do it.\n\nnow")
})

test("@file attaches files inside the project only", () => {
    const cwd = project({ "a.txt": "alpha", "node_modules/x": "x" })
    symlinkSync(project({ k: "key" }), join(cwd, "link"))
    const result = attachFiles(cwd, "read @a.txt, then @link/k and @nothing or me@mail.com")
    assert.deepEqual([result.attached, result.skipped], [["a.txt"], ["link/k"]])
    assert.match(result.text, /<file path="a.txt">\nalpha/)
    assert.doesNotMatch(result.text, /key\n/)
    assert.deepEqual(listFiles(cwd), ["a.txt"])
})

test("chats can be named and copied", () => {
    const session = newSession("/n")
    session.add({ role: "user", content: "hello", timestamp: 0 })
    session.rename("Greeting")
    const copy = cloneSession("/n", session)
    copy.add({ role: "user", content: "more", timestamp: 0 })
    assert.deepEqual([openSession("/n", session.id).messages.length, copy.messages.length, copy.name], [1, 2, "Greeting"])
    assert.ok(listSessions("/n").every(s => s.title === "Greeting"))
})

test("replies are written a whole line at a time", () => {
    const out: string[] = []
    const reply = markdown(text => out.push(text))
    reply.push("one\ntw")
    reply.push("o")
    assert.deepEqual(out, ["one\n"])
    reply.end()
    assert.deepEqual(out, ["one\n", "two\n"])
})
