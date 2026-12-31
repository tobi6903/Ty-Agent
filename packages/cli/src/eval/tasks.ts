/**
 * Small tasks with a known right answer. `check` is added only after the model
 * has finished, so it can neither read it nor change it.
 */
export interface EvalTask {
    name: string
    prompt: string
    files: Record<string, string>
    /** A Node script that exits 0 if the task was done. */
    check: string
}

const assert = `const assert = require("node:assert/strict")\n`

export const TASKS: EvalTask[] = [
    {
        name: "write-function",
        prompt: "Create slug.js exporting (module.exports) a function slug(text) that lowercases, turns runs of anything but letters and digits into one dash, and trims dashes.",
        files: {},
        check: assert + `const slug = require("./slug.js")
assert.equal(slug("Hello, World!"), "hello-world")
assert.equal(slug("  --A  b__C-- "), "a-b-c")
assert.equal(slug(""), "")`,
    },
    {
        name: "fix-bug",
        prompt: "total() in cart.js gives wrong results. Fix it.",
        files: { "cart.js": "module.exports = function total(prices) {\n    return prices.slice(1).reduce((a, b) => a + b, 0)\n}\n" },
        check: assert + `const total = require("./cart.js")
assert.equal(total([10, 20, 30]), 60)
assert.equal(total([5]), 5)
assert.equal(total([]), 0)`,
    },
    {
        name: "rename-across-files",
        prompt: "Rename the function getUsr to getUser everywhere in this project.",
        files: {
            "lib/users.js": "function getUsr(id) { return { id } }\nmodule.exports = { getUsr }\n",
            "a.js": "const { getUsr } = require('./lib/users.js')\nmodule.exports = () => getUsr(1)\n",
            "b.js": "const users = require('./lib/users.js')\nmodule.exports = () => users.getUsr(2)\n",
        },
        check: assert + `const fs = require("node:fs")
for (const f of ["lib/users.js", "a.js", "b.js"]) assert.ok(!fs.readFileSync(f, "utf8").includes("getUsr"), f)
assert.equal(require("./a.js")().id, 1)
assert.equal(require("./b.js")().id, 2)`,
    },
    {
        name: "find-fact",
        prompt: "Which port does the server use? Write just the number to answer.txt.",
        files: {
            "config/defaults.json": "{ \"port\": 3000 }\n",
            "server.js": "const defaults = require('./config/defaults.json')\nconst override = require('./config/local.js')\nconst port = override.port ?? defaults.port\nmodule.exports = port\n",
            "config/local.js": "module.exports = { port: 8137 }\n",
        },
        check: assert + `assert.equal(require("node:fs").readFileSync("answer.txt", "utf8").trim(), "8137")`,
    },
    {
        name: "edge-cases",
        prompt: "Make parseDuration in duration.js also handle hours (h) and combinations such as 1h30m. It returns seconds, and throws an Error for anything it cannot read.",
        files: {
            "duration.js": "module.exports = function parseDuration(text) {\n    const [, n, unit] = text.match(/^(\\d+)([ms])$/)\n    return Number(n) * (unit === 'm' ? 60 : 1)\n}\n",
        },
        check: assert + `const parse = require("./duration.js")
assert.equal(parse("45s"), 45)
assert.equal(parse("2h"), 7200)
assert.equal(parse("1h30m"), 5400)
assert.equal(parse("1h2m3s"), 3723)
for (const bad of ["", "abc", "10", "5x", "1h junk"]) assert.throws(() => parse(bad), Error, bad)`,
    },
    {
        name: "csv-parser",
        prompt: "parseCsv in csv.js breaks on real files. Make it follow the usual CSV rules (RFC 4180). It returns an array of rows, each an array of strings.",
        files: { "csv.js": "module.exports = function parseCsv(text) {\n    return text.split('\\n').map(line => line.split(','))\n}\n" },
        check: assert + `const parse = require("./csv.js")
assert.deepEqual(parse("a,b\\nc,d"), [["a", "b"], ["c", "d"]])
assert.deepEqual(parse("a,b\\r\\nc,d\\r\\n"), [["a", "b"], ["c", "d"]])
assert.deepEqual(parse('"x,y",z'), [["x,y", "z"]])
assert.deepEqual(parse('"say ""hi""",2'), [['say "hi"', "2"]])
assert.deepEqual(parse('"two\\nlines",2'), [["two\\nlines", "2"]])
assert.deepEqual(parse("a,,"), [["a", "", ""]])
assert.deepEqual(parse(""), [])`,
    },
    {
        name: "task-order",
        prompt: "Create order.js exporting a function order(tasks), where tasks maps each task name to the names it depends on. Return every task, including ones named only as a dependency, each after its dependencies. Among tasks that are ready, take the alphabetically first. Throw an Error whose message names the tasks in a cycle if there is one.",
        files: {},
        check: assert + `const order = require("./order.js")
assert.deepEqual(order({}), [])
assert.deepEqual(order({ b: ["a"], c: [] }), ["a", "b", "c"])
assert.deepEqual(order({ z: [], a: ["z"], m: [] }), ["m", "z", "a"])
assert.deepEqual(order({ x: ["y", "y"] }), ["y", "x"])
assert.throws(() => order({ p: ["q"], q: ["p"], r: [] }), e => /p/.test(e.message) && /q/.test(e.message))
assert.throws(() => order({ s: ["s"] }), /s/)`,
    },
    {
        name: "money-split",
        prompt: "Customers report that the shares of a split bill do not add up to the total. Fix it. Amounts are in dollars with cents, and no two shares may differ by more than one cent.",
        files: {
            "bill.js": "const split = require('./lib/split.js')\nmodule.exports = (items, people) => split(items.reduce((sum, item) => sum + item.price, 0), people)\n",
            "lib/split.js": "const round = require('./round.js')\nmodule.exports = (total, people) => Array(people).fill(round(total / people))\n",
            "lib/round.js": "module.exports = amount => Math.round(amount * 100) / 100\n",
        },
        check: assert + `const bill = require("./bill.js")
for (const [prices, people] of [[[10], 3], [[0.1, 0.2], 2], [[100], 7], [[0.05], 4], [[19.99, 5.01, 0.01], 6], [[30], 3]]) {
    const shares = bill(prices.map(price => ({ price })), people)
    const cents = shares.map(s => Math.round(s * 100))
    assert.equal(shares.length, people)
    assert.ok(shares.every((s, i) => Math.abs(s * 100 - cents[i]) < 1e-6), "whole cents")
    assert.equal(cents.reduce((a, b) => a + b), prices.reduce((a, p) => a + Math.round(p * 100), 0), "adds up")
    assert.ok(Math.max(...cents) - Math.min(...cents) <= 1, "even")
}`,
    },
]
