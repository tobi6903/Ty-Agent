import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { newSession, openSession } from "../src/session/session.js"
import { createSnapshots } from "../src/session/snapshots.js"

process.env.TY_AGENT_HOME = mkdtempSync(join(tmpdir(), "ty-home-"))

function project() {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ty-")))
    const put = (path: string, content: string) => {
        mkdirSync(join(cwd, path, ".."), { recursive: true })
        writeFileSync(join(cwd, path), content)
    }
    const get = (path: string) => readFileSync(join(cwd, path), "utf-8")
    return { cwd, put, get, has: (path: string) => existsSync(join(cwd, path)), snapshots: createSnapshots(cwd) }
}

test("undo reverses edits, deletions and new files", async () => {
    const { cwd, put, get, has, snapshots } = project()
    put("a", "one\r\n")
    put("gone", "keep me")
    put("with space/[x]", "old")
    const before = await snapshots.take()
    put("a", "two")
    rmSync(join(cwd, "gone"))
    put("with space/[x]", "new")
    put("new/deep/file", "x")
    const after = await snapshots.take()
    await snapshots.apply(await snapshots.plan(before, after.tree))
    assert.equal(get("a"), "one\r\n")
    assert.equal(get("gone"), "keep me")
    assert.equal(get("with space/[x]"), "old")
    assert.equal(has("new"), false)
})

test("undo leaves later edits and unrelated files alone", async () => {
    const { put, get, snapshots } = project()
    put("a", "1")
    put("b", "1")
    const before = await snapshots.take()
    put("a", "2")
    put("made", "by ty")
    const after = await snapshots.take()
    put("a", "mine")
    put("made", "mine too")
    put("b", "also mine")
    const plan = await snapshots.plan(before, after.tree)
    assert.deepEqual(plan.skipped.sort(), ["a", "made"])
    await snapshots.apply(plan)
    assert.deepEqual([get("a"), get("made"), get("b")], ["mine", "mine too", "also mine"])
})

test("undo never deletes a file that was only ignored before", async () => {
    const { put, get, snapshots } = project()
    put(".gitignore", ".env\n")
    put(".env", "secret")
    const before = await snapshots.take()
    put(".gitignore", "")
    const after = await snapshots.take()
    await snapshots.apply(await snapshots.plan(before, after.tree))
    assert.equal(get(".env"), "secret")
    assert.equal(get(".gitignore"), ".env\n")
})

test("undo does not overwrite a folder that replaced a deleted file", async () => {
    const { cwd, put, get, snapshots } = project()
    put("a", "file")
    const before = await snapshots.take()
    rmSync(join(cwd, "a"))
    const after = await snapshots.take()
    put("a/mine", "x")
    const plan = await snapshots.plan(before, after.tree)
    assert.deepEqual(plan.skipped, ["a"])
    await snapshots.apply(plan)
    assert.equal(get("a/mine"), "x")
})

test("the project's own git repository is untouched", async () => {
    const { cwd, put, snapshots } = project()
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf-8" })
    git("init", "--quiet")
    put("a", "1")
    git("add", "a")
    const status = git("status", "--porcelain")
    const before = await snapshots.take()
    put("a", "2")
    const after = await snapshots.take()
    await snapshots.apply(await snapshots.plan(before, after.tree))
    assert.equal(git("status", "--porcelain"), status)
})

test("undone turns stay undone after reopening", () => {
    const session = newSession("/q")
    for (const content of ["one", "two", "three"]) {
        session.beginTurn()
        session.add({ role: "user", content, timestamp: 0 })
    }
    session.undo()
    session.undo()
    session.beginTurn()
    session.add({ role: "user", content: "four", timestamp: 0 })
    const loaded = openSession("/q", session.id)
    assert.deepEqual(loaded.messages.map(m => m.content), ["one", "four"])
    assert.equal(loaded.turns.length, 2)
})
