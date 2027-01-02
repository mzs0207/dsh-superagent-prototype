/** The cross-workspace conversation inbox; opening a row confirms only its displayed result. */
import { useState } from 'react'
import { CONVERSATION_FILTERS, type ConversationFilter } from '../app/api.ts'
import type { ConversationRow } from '../app/conversations.ts'
import { usePoll } from './api.ts'
import { Button, Input, Pill, Tag } from './controls.tsx'
import type { RepairReference } from '../app/memory.ts'
import { useAction, usePanel } from './provider.tsx'
import { Hint, LoadState, When } from './widgets.tsx'
import { ActivityDetails, Efficiency } from './activity.tsx'

const orders = ['recent', 'duration', 'tokens', 'repeats'] as const

function SessionRow({ row, reload }: { row: ConversationRow; reload: () => Promise<void> }) {
  const { t, call, openSession } = usePanel()
  const open = useAction(async () => {
    if (await openSession(row.id) && row.result?.unread) {
      await call('POST conversations/:id/read', { id: row.id, body: { seq: row.result.seq, at: row.result.at } })
      await reload()
    }
  })
  return <li className="dt-row dt-link">
    <div className="dt-row-title"><button type="button" className="dt-open" disabled={open.busy}
      onClick={() => { void open.run() }}>{row.title}</button></div>
    <div className="dt-row-meta">
      <span>{t(`conversationKind.${row.kind}`)}</span>
      {row.needsAttention ? <Tag tone="warning">{t('conversationFilter.attention')}</Tag>
        : row.running ? <Tag tone="info">{t('conversationFilter.running')}</Tag> : null}
      {row.result?.unread && <Tag tone="quiet">{t(`conversationResult.${row.result.outcome}`)} · {t('conversationUnread')}</Tag>}
      <When at={new Date(row.updatedAt).toISOString()} />
    </div>
    {row.activity && <ActivityDetails value={row.activity} t={t} />}
  </li>
}

export function ConversationListPage({ filter }: { filter: ConversationFilter }) {
  const { t, call, navigate } = usePanel()
  const [offset, setOffset] = useState(0)
  const [order, setOrder] = useState<typeof orders[number]>('recent')
  const [analysis, setAnalysis] = useState(false)
  const [matches, setMatches] = useState<RepairReference[]>()
  const find = useAction(async (query: string) => setMatches(await call('POST repairs/search', { body: { query } })))
  const { data, error, reload } = usePoll(() => call('GET conversations', { query: { filter, offset, order } }), [call, filter, offset, order])
  return <>
    <div className="dt-filters">
      {CONVERSATION_FILTERS.map(value => <Pill key={value} active={value === filter}
        onClick={() => { setOffset(0); navigate({ page: 'conversations', query: { filter: value } }, true) }}>{t(`conversationFilter.${value}`)}</Pill>)}
      <select className="dt-select" value={order} aria-label={t('activityOrder')} onChange={e => { setOrder(e.target.value as typeof order); setOffset(0) }}>
        {orders.map(value => <option key={value} value={value}>{t(`activityOrder.${value}`)}</option>)}
      </select>
      <Button size="sm" variant="outline" onClick={() => setAnalysis(!analysis)}>{t('activityEfficiency')}</Button>
    </div>
    {analysis && <Efficiency />}
    <details className="dt-card">
      <summary>{t('repairLookUp')}</summary>
      <form className="dt-actions" onSubmit={event => {
        event.preventDefault()
        const query = String(new FormData(event.currentTarget).get('query') ?? '').trim()
        if (query) void find.run(query)
      }}>
        <Input name="query" maxLength={1000} required disabled={find.busy} aria-label={t('repairQuery')} placeholder={t('repairQuery')} onChange={() => setMatches(undefined)} />
        <Button size="sm" type="submit" disabled={find.busy}>{t('repairLookUp')}</Button>
      </form>
      {matches && <Hint>{t(matches.length ? 'repairCaveat' : 'repairEmpty')}</Hint>}
      {matches?.map(item => <article key={item.id} className="dt-card">
        <button className="dt-textlink" type="button" onClick={() => navigate({ page: 'execution', id: item.id })}>{item.title} · !{item.mr}</button>
        <p>{t('deliveryCause')}：{item.cause}</p><p>{t('deliveryChanges')}：{item.changes}</p>
        <Hint>{t('deliveryLiveVerification')} · test {item.commit.slice(0, 12)} · {new Date(item.at).toLocaleString()}</Hint>
      </article>)}
    </details>
    <LoadState error={error} loading={!data} />
    {data && (data.items.length ? <ul className="dt-list">{data.items.map(row => <SessionRow key={row.id} row={row} reload={reload} />)}</ul>
      : <Hint>{t('conversationListEmpty')}</Hint>)}
    {(offset > 0 || data?.next_offset != null) && <div className="dt-filters">
      <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 20))}>{t('conversationPrevious')}</Button>
      <Button size="sm" variant="outline" disabled={data?.next_offset == null} onClick={() => {
        if (data?.next_offset != null) setOffset(data.next_offset)
      }}>{t('conversationNext')}</Button>
    </div>}
  </>
}
