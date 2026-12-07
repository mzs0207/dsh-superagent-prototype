/** Public delivery evidence; missing checkpoints stay unknown, and publication never implies deployment. */
import { latestReport, type Ticket } from '../../core/index.ts'
import { KV } from '../../kv.ts'
import type { Store } from '../store.ts'

/** Expose only credential-free HTTP(S) artifact links in the delivery card. */
function artifactUrl(value: string | undefined): string | undefined {
  if (!value) return
  try {
    const url = new URL(value)
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href
  } catch { /* Invalid artifact links remain plain text evidence. */ }
}

export function deliveryCard(store: Pick<Store, 'get' | 'triggers'>, ticket: Ticket) {
  const report = latestReport(ticket), origin = store.triggers.get(ticket.origin.triggerId)
  const state = origin?.source === 'zentao' ? store.get(KV.zentao.workflow(ticket.id)) ?? {} : undefined
  const repository = typeof origin?.meta.repository === 'string' ? artifactUrl(origin.meta.repository) : undefined
  const workflow = state && {
    cause: state.cause, changes: state.changes, reproduction: state.reproduction, tests: state.tests, head: state.head,
    mr: state.mr ? { number: state.mr, url: repository ? artifactUrl(`${repository.replace(/\/$/, '')}/-/merge_requests/${state.mr}`) : undefined } : undefined,
    mergeCommit: state.mergeCommit, testCommit: state.testCommit, testVerification: state.testVerification,
    published: state.published === true, resolved: state.resolved === true,
    deployment: state.deployment && { at: state.deployment.at, builds: state.deployment.builds.map(build => ({
      number: build.number, service: build.service, commit: build.commit, url: artifactUrl(build.url),
    })) },
    liveVerification: state.liveVerification,
  }
  return { scope: ticket.mandate.scope, summary: report?.summary,
    humanAction: ticket.attention?.question ?? (report?.state === 'blocked' || report?.state === 'failed' ? report.summary : undefined), workflow }
}
export type DeliveryCard = ReturnType<typeof deliveryCard>
