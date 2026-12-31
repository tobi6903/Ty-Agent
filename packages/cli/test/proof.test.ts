import assert from "node:assert/strict"
import { test } from "node:test"
import { formatReport, Proof, suspicious } from "../src/proof/proof.js"

/** A project where the check passes once `fixed` is set. */
function world() {
    const state = { fixed: false, changed: [] as string[] }
    const proof = new Proof({
        run: async () => ({ passed: state.fixed, output: state.fixed ? "4 passed" : "1 failed" }),
        changed: async () => state.changed,
    })
    const agree = (check: object = { command: "npm test" }) => proof.tool().execute({ checks: [check] })
    const work = (fixed: boolean) => Object.assign(state, { fixed, changed: ["login.ts"] })
    return { state, proof, agree, work }
}
const verdict = async (proof: Proof) => (await proof.report())?.verdict

test("fail then pass is proof", async () => {
    const { proof, agree, work } = world()
    await agree()
    work(true)
    assert.equal(await proof.verify(), undefined)
    assert.equal(await verdict(proof), "proven")
    assert.match(formatReport((await proof.report())!), /before: fail → after: pass/)
})

test("failing checks are sent back and never reported as done", async () => {
    const { proof, agree, work } = world()
    await agree()
    work(false)
    assert.match((await proof.verify())!, /1 failed/)
    assert.equal(await verdict(proof), "failed")
})

test("a check that already passed proves little", async () => {
    const { state, proof, agree } = world()
    state.fixed = true
    await agree()
    await proof.verify()
    assert.equal(await verdict(proof), "weak")
})

test("a baseline taken after changes does not count", async () => {
    const { proof, agree, work } = world()
    work(false)
    await agree()
    work(true)
    await proof.verify()
    assert.equal(await verdict(proof), "weak")
})

test("expected text must be in the output", async () => {
    const { proof, agree, work } = world()
    await agree({ command: "npm test", expect: "5 passed" })
    work(true)
    assert.ok(await proof.verify())
})

test("changes without a contract are unverified; questions get no report", async () => {
    const { proof, work } = world()
    assert.equal(await proof.report(), undefined)
    work(true)
    assert.equal(await verdict(proof), "unverified")
})

test("files wait for a contract, unless the user declined one", async () => {
    const { proof, agree } = world()
    const write = { id: "1", name: "write", arguments: {} }
    assert.match(proof.blocks(write)!, /contract/)
    assert.equal(proof.blocks({ ...write, name: "read" }), undefined)
    await agree()
    assert.equal(proof.blocks(write), undefined)
    const other = world().proof
    other.decline()
    assert.equal(other.blocks(write), undefined)
})

test("checks can be added but not replaced", async () => {
    const { proof, agree } = world()
    await agree({ command: "a" })
    await agree({ command: "a" })
    await agree({ command: "b" })
    assert.deepEqual(proof.checks.map(c => c.command), ["a", "b"])
})

test("flags changes to what the checks test", () => {
    const changed = ["src/login.ts", "test/login.ts", "verify.sh", "package.json", "a.spec.js"]
    assert.deepEqual(suspicious(changed, [{ command: "bash ./verify.sh" }]), changed.slice(1))
})

test("an oversized contract is refused before the user is asked", async () => {
    const { proof, agree } = world()
    for (const command of ["a", "b", "c", "d", "e"]) await agree({ command })
    const contract = (command: string) => ({ id: "1", name: "contract", arguments: { checks: [{ command }] } })
    assert.match(proof.blocks(contract("f"))!, /at most 5/)
    assert.equal(proof.blocks(contract("a")), undefined)
})
