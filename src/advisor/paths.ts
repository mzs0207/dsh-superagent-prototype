import { dirname, join, relative, resolve, sep } from 'node:path'
import { sensitive } from './evidence.ts'

// The optional DSH filesystem belongs to the execution world; its target identity is opaque.
interface Files<T> {
  resolve(path: string, options: { cwd?: string; signal: AbortSignal }): Promise<T>
  contains(parent: T, child: T): boolean
  processPath(target: T): string
  readBytes(target: T, signal: AbortSignal, maxBytes: number): Promise<Uint8Array>
}

/** Lexical prefilter only. The one exceptional dot directory must also pass the Git and canonical checks below. */
export function candidateFile(file: string) {
  if (!file || file.includes('\0') || file.startsWith('~')) return false
  const name = file.replace(/^\.[\\/]/, '')
  return !!name && !sensitive.test(name.replace(/(^|[\\/])\.worktrees(?=[\\/][^\\/]+[\\/].)/, '$1worktrees'))
}

/** Read bounded Git metadata only, never a path chosen by a gitfile outside this repository. */
async function registered<T>(fs: Files<T>, root: T, repo: string, tree: string, signal: AbortSignal) {
  async function marker(path: string) {
    const target = await fs.resolve(path, { signal })
    if (!fs.contains(root, target) || fs.processPath(target) !== path) return ''
    return new TextDecoder().decode(await fs.readBytes(target, signal, 4096)).trimEnd()
  }
  const gitfile = join(tree, '.git')
  const pointer = /^gitdir: ([^\r\n\0]+)$/.exec(await marker(gitfile))
  if (!pointer) return false
  const admin = resolve(tree, pointer[1]!)
  if (dirname(admin) !== join(repo, '.git', 'worktrees')) return false
  const back = await marker(join(admin, 'gitdir'))
  if (!back || resolve(admin, back) !== gitfile) return false
  const common = await marker(join(admin, 'commondir'))
  return !!common && resolve(admin, common) === join(repo, '.git')
}

/** Verify both the supplied spelling and the execution-world target. A symlink cannot switch checkouts. */
export async function scopedTarget<T>(fs: Files<T>, root: T, cwd: string, file: string, signal: AbortSignal, verified?: Set<string>) {
  try {
    // DSH resolves parent segments physically. Lexically collapsing them before a symlink changes the target.
    const target = await fs.resolve(file, { cwd, signal })
    if (!fs.contains(root, target) || !candidateFile(file)) return
    const local = relative(cwd, resolve(cwd, file))
    const canonical = relative(cwd, fs.processPath(target))
    if (!candidateFile(local) || !candidateFile(canonical)) return
    const parts = local.split(sep), index = parts.indexOf('.worktrees')
    if (index < 0) return sensitive.test(canonical) ? undefined : target
    if (canonical !== local) return
    const repo = join(cwd, ...parts.slice(0, index))
    const tree = join(repo, '.worktrees', parts[index + 1]!)
    if (!verified?.has(tree)) {
      if (!await registered(fs, root, repo, tree, signal)) return
      verified?.add(tree)
    }
    return target
  } catch (error) {
    // A removed checkout, denied metadata read or oversized marker provides no authority.
    signal.throwIfAborted()
    if (error instanceof Error && ('code' in error || error.name === 'FsError')) return
    throw error
  }
}
