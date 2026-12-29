import { key } from '../core/ids.ts'

// Keep scoped fingerprints, not test names, parameters, raw commands or output in the turn state.
export interface PytestRun { directory: string; selectors: string[] }
interface FailedCase { id: string; family: string; file: string }
interface Obligation { since: number; cases?: FailedCase[]; covered?: Set<string>; failed?: boolean }
const FILE = /^(?:\.\/)?[\w./-]+\.py$/
const NODE = /^([\w./-]+\.py)((?:::[\w.-]+)+)(\[.*\])?$/
const clean = (output: string) => output.replace(/\x1b\[[\d;]*m/g, '')
const fingerprint = (directory: string, name: string) => key(directory, name.replace(/^\.\//, ''))

/** Only a single, unfiltered pytest invocation can prove coverage from quiet output and explicit selectors. */
export function pytestRun(directory: string, args: string[]): PytestRun {
  const selectors: string[] = []
  for (const arg of args.slice(1)) {
    if (/^(?:-[qvsx]+|--quiet|--verbose|--disable-warnings|--tb=\w+)$/.test(arg)) continue
    if (!FILE.test(arg) && !NODE.test(arg)) return { directory, selectors: [] }
    selectors.push(fingerprint(directory, arg))
  }
  return { directory, selectors }
}

function failures(run: PytestRun, text: string) {
  const output = clean(text)
  const count = Number(output.match(/\b(\d+) failed\b/i)?.[1])
  if (!count || count > 128 || /\b[1-9]\d* errors?\b|\[output truncated/i.test(output)) return
  const cases = new Map<string, FailedCase>()
  for (const match of output.matchAll(/^FAILED\s+(.+?)(?:\s+-\s+.*)?$/gm)) {
    const node = NODE.exec(match[1]!.trim())
    if (!node) return
    const id = fingerprint(run.directory, node[0])
    cases.set(id, { id, family: fingerprint(run.directory, node[1]! + node[2]!), file: fingerprint(run.directory, node[1]!) })
    if (cases.size > count) return
  }
  if (cases.size === count) return [...cases.values()]
}

function passedNodes(run: PytestRun, output: string) {
  const passed = new Set<string>()
  for (const line of output.split('\n')) {
    const node = /^(?:PASSED\s+(.+?)|(.+?)\s+PASSED)(?:\s+\[\s*\d+%\])?\s*$/.exec(line)
    const name = node?.[1] ?? node?.[2]
    if (name && NODE.test(name)) passed.add(fingerprint(run.directory, name))
  }
  return passed
}

/** Outstanding checks survive edits. Only a fresh, complete rerun or proof for every failed case releases them. */
export class Verification {
  private readonly open = new Map<string, Obligation>()
  private readonly active = new Map<string, { target: string; run?: PytestRun; start: number }>()
  private sequence = 0

  get complete() { return !this.open.size }
  get failed() {
    for (const obligation of this.open.values()) if (obligation.failed) return true
    return false
  }
  has(target: string) { return this.open.has(target) }
  reset() { this.open.clear(); this.active.clear() }
  edited() {
    this.active.clear()
    for (const obligation of this.open.values()) obligation.covered = undefined
  }
  start(callId: string, target: string, run?: PytestRun) {
    this.active.set(callId, { target, run, start: ++this.sequence })
    if (!this.open.has(target)) this.open.set(target, { since: 0 })
  }
  cancel(callId: string) {
    const call = this.active.get(callId)
    if (!call) return
    this.active.delete(callId)
    if (this.open.get(call.target)?.since === 0 && !this.pending(call.target)) this.open.delete(call.target)
  }
  private pending(target: string) {
    for (const active of this.active.values()) if (active.target === target) return true
    return false
  }
  settle(callId: string, outcome: string, text: string) {
    const current = this.active.get(callId)
    if (!current || outcome === 'pending') return
    this.active.delete(callId)
    const { target, run, start } = current
    if (outcome !== 'passed') {
      const cases = outcome === 'failed' && run ? failures(run, text) : undefined
      this.open.set(target, { since: this.sequence, cases, failed: outcome === 'failed' || this.open.get(target)?.failed })
      return
    }
    const output = run && (this.open.size > 1 || this.open.get(target)?.cases) ? clean(text) : undefined
    const count = Number(output?.match(/\b(\d+) passed\b/i)?.[1])
    const skipped = !!output && /\b[1-9]\d* (?:skipped|xfailed|xpassed)\b|\[output truncated/i.test(output)
    let passed: Set<string> | undefined
    for (const [id, obligation] of this.open) {
      if (start <= obligation.since || this.pending(id)) continue
      const { cases } = obligation
      if (id === target && (!cases || (!skipped && count >= cases.length))) {
        this.open.delete(id)
        continue
      }
      if (!cases || !run || !output) continue
      passed ??= passedNodes(run, output)
      const selectors = run.selectors
      const selected = (c: FailedCase) => selectors.includes(c.id) || selectors.includes(c.family) || selectors.includes(c.file)
      // A count from an unrelated selector must not fill a missing parameter in a selected test family.
      const other = selectors.filter(selector => !cases.some(c => selector === c.id || selector === c.family || selector === c.file))
      const infer = !skipped && selectors.length && !/\b[1-9]\d* deselected\b/i.test(output) &&
        count >= other.length + cases.filter(selected).length
      for (const c of cases) {
        if (passed.has(c.id) || (infer && selected(c))) (obligation.covered ??= new Set()).add(c.id)
      }
      if (obligation.covered?.size === cases.length) this.open.delete(id)
    }
  }
}
