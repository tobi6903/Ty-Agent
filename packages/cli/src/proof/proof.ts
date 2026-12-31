/**
 * Proof of done. The model says how success will be checked, and Ty, not the
 * model, runs those checks before and after the work and reports the result.
 */
import type { AgentTool, AgentToolCall } from "@ty-agent/agent"

export const MAX_ATTEMPTS = 3
const MAX_CHECKS = 5

export interface Check {
    command: string
    /** Text the output must contain, besides the command succeeding. */
    expect?: string
}

export interface Result {
    passed: boolean
    output: string
}

export interface CheckReport extends Check {
    before: Result
    /** Files had already changed when "before" was run. */
    lateBaseline: boolean
    after?: Result
}

export type Verdict = "proven" | "weak" | "failed" | "unverified"

export interface Report {
    verdict: Verdict
    note?: string
    checks: CheckReport[]
    dropped?: string[]
    /** Undefined when there was no snapshot to compare with. */
    changed?: string[]
    attempts: number
}

export interface ProofHost {
    run(command: string, signal?: AbortSignal): Promise<Result>
    /** Files changed since the prompt was sent, if that can be known. */
    changed(): Promise<string[] | undefined>
}

export function parseChecks(args: Record<string, any>): Check[] {
    const checks = args.checks
    if (!Array.isArray(checks) || checks.length === 0) throw new Error('"checks" must be a non-empty list')
    return checks.map(c => {
        if (typeof c?.command !== "string" || !c.command.trim()) throw new Error("Every check needs a command")
        if (c.expect !== undefined && typeof c.expect !== "string") throw new Error('"expect" must be text')
        return { command: c.command, ...(c.expect ? { expect: c.expect } : {}) }
    })
}

export const describeChecks = (args: Record<string, any>) => {
    try {
        return parseChecks(args)
            .map(c => `  ${c.command}${c.expect ? `   (output must contain "${c.expect}")` : ""}`)
            .join("\n")
    } catch {
        return "  (not a valid contract)"
    }
}

/** Changes to these could make a check pass without the work being right. */
export function suspicious(changed: string[], checks: Check[]): string[] {
    const words = new Set(checks.flatMap(c => c.command.split(/[\s"'=;|&()<>]+/)).map(w => w.replace(/^\.\//, "")))
    return changed.filter(path =>
        words.has(path)
        || /(^|\/)(tests?|specs?|__tests__)\/|(^|\/)test_[^/]*$|[._](test|spec)\.[^/]+$|(^|\/)package\.json$/.test(path))
}

export class Proof {
    readonly checks: CheckReport[] = []
    attempts = 0
    /** Commands of checks that were replaced, so the report can say so. */
    readonly dropped: string[] = []
    private declined = false
    private acted = false
    private host: ProofHost

    constructor(host: ProofHost) {
        this.host = host
    }

    get hasContract() {
        return this.checks.length > 0
    }

    /** Why this call may not run yet, if it may not. */
    blocks(call: AgentToolCall): string | undefined {
        if (call.name === "contract") {
            try {
                const kept = call.arguments.replace === true ? 0 : this.checks.length
                const added = call.arguments.replace === true ? parseChecks(call.arguments) : this.additions(call.arguments)
                if (kept + added.length <= MAX_CHECKS) return
            } catch (error) {
                return (error as Error).message
            }
            return `Not added: at most ${MAX_CHECKS} checks, and ${this.checks.length} are recorded. Set "replace" to swap them for new ones.`
        }
        if (call.name !== "write" && call.name !== "edit") return
        if (this.hasContract || this.declined) return
        return "Not run. Call the contract tool first, saying how success will be checked, then retry."
    }

    /** The checks in this call that are not recorded yet. */
    private additions(args: Record<string, any>): Check[] {
        return parseChecks(args).filter(c =>
            !this.checks.some(old => old.command === c.command && old.expect === c.expect))
    }

    decline() {
        this.declined = true
    }

    /** Records that something ran which may have changed things. */
    note(call: AgentToolCall) {
        if (call.name !== "read" && call.name !== "contract") this.acted = true
    }

    tool(): AgentTool {
        return {
            name: "contract",
            description: "Declare how success will be checked, before changing anything. "
                + "Ty runs these commands in the project directory now and again when you finish. "
                + "A check passes when the command exits 0, so do not pipe into commands that hide a failure. "
                + "Use expect only for text you are sure the command prints. "
                + "Set replace to swap out wrong checks; the user must accept it and the report records it.",
            executionMode: "sequential",
            parameters: {
                properties: {
                    checks: {
                        type: "array",
                        items: {
                            type: "object",
                            properties: {
                                command: { type: "string", description: "Shell command that exits 0 only if the work is right" },
                                expect: { type: "string", description: "Text its output must contain" },
                            },
                            required: ["command"],
                        },
                    },
                    replace: { type: "boolean", description: "Drop the earlier checks and record only these" },
                },
                required: ["checks"],
            },
            execute: async (args, signal) => {
                if (args.replace === true) {
                    const next = new Set(parseChecks(args).map(c => c.command))
                    this.dropped.push(...this.checks.map(c => c.command).filter(c => !next.has(c)))
                    this.checks.length = 0
                }
                const added = this.additions(args)
                if (this.checks.length + added.length > MAX_CHECKS) throw new Error(`At most ${MAX_CHECKS} checks`)
                const lines: string[] = []
                for (const check of added) {
                    const lateBaseline = (await this.host.changed())?.length !== 0
                    const before = await this.runCheck(check, signal)
                    this.checks.push({ ...check, before, lateBaseline })
                    lines.push(`${before.passed ? "passes" : "fails"} now: ${check.command}`)
                }
                return `Contract recorded.\n${lines.join("\n")}\n`
                    + "A check that already passes proves nothing about your change."
            },
        }
    }

    private async runCheck(check: Check, signal?: AbortSignal): Promise<Result> {
        const result = await this.host.run(check.command, signal)
        const passed = result.passed && (!check.expect || result.output.includes(check.expect))
        return { passed, output: result.output.trim().split("\n").slice(-15).join("\n").slice(-1500) }
    }

    /** Runs every check on the finished work. Returns what to tell the model if any fail. */
    async verify(signal?: AbortSignal): Promise<string | undefined> {
        this.attempts++
        for (const check of this.checks) check.after = await this.runCheck(check, signal)
        const failed = this.checks.filter(c => !c.after!.passed)
        if (failed.length === 0) return
        return "[Ty check] The work is not done. These checks fail:\n\n"
            + failed.map(c => `$ ${c.command}\n${c.expect ? `(must print "${c.expect}")\n` : ""}${c.after!.output}`).join("\n\n")
            + "\n\nFix the cause. Do not weaken or bypass the checks. If a check itself is wrong, tell the user."
    }

    /** Nothing to report for a prompt that only asked a question. */
    async report(note?: string): Promise<Report | undefined> {
        const changed = await this.host.changed()
        const worked = changed ? changed.length > 0 : this.acted
        if (!this.hasContract && !worked) return

        let verdict: Verdict
        if (note || !this.hasContract || this.checks.some(c => !c.after)) verdict = "unverified"
        else if (this.checks.some(c => !c.after!.passed)) verdict = "failed"
        else if (this.checks.some(c => !c.before.passed && !c.lateBaseline)) verdict = "proven"
        else verdict = "weak"

        return {
            verdict,
            note: note ?? (this.hasContract ? undefined : "No checks were agreed for this work."),
            checks: this.checks,
            dropped: this.dropped.length ? this.dropped : undefined,
            changed,
            attempts: this.attempts,
        }
    }
}

const HEADLINES: Record<Verdict, string> = {
    proven: "✓ PROVEN: a check that failed before now passes",
    weak: "~ CHECKS PASS, BUT PROVE LITTLE: none was seen failing before the changes",
    failed: "✗ NOT DONE: checks are failing",
    unverified: "? NOT VERIFIED",
}

/** `full` adds the output of each check. */
export function formatReport(report: Report, full = false): string {
    const lines = [HEADLINES[report.verdict]]
    if (report.note) lines.push(`  ${report.note}`)
    for (const c of report.checks) {
        const before = c.lateBaseline ? "not known" : c.before.passed ? "pass" : "fail"
        const after = c.after ? (c.after.passed ? "pass" : "fail") : "not run"
        lines.push(`  ${c.command}${c.expect ? `  (expects "${c.expect}")` : ""}`)
        lines.push(`    before: ${before} → after: ${after}`)
        const output = c.after?.output
        if (output && (full || !c.after!.passed)) lines.push(...output.split("\n").map(l => `    | ${l}`))
    }
    if (report.dropped) lines.push(`  ⚠ ${report.dropped.length} earlier check(s) were replaced: ${report.dropped.join(" ; ")}`)
    if (report.changed) {
        const list = full ? report.changed : report.changed.slice(0, 8)
        const more = report.changed.length - list.length
        lines.push(`  ${report.changed.length} file(s) changed${list.length ? ": " : ""}${list.join(", ")}${more ? ` and ${more} more` : ""}`)
        const risky = suspicious(report.changed, report.checks)
        if (risky.length) lines.push(`  ⚠ review these, they affect what the checks test: ${risky.join(", ")}`)
    }
    if (report.attempts > 1) lines.push(`  ${report.attempts} rounds of checking`)
    return lines.join("\n")
}
