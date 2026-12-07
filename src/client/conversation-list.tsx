/** The cross-workspace conversation inbox; opening a row confirms only its displayed result. */
import { useState } from 'react'
import { CONVERSATION_FILTERS, type ConversationFilter } from '../app/api.ts'
import type { ConversationRow } from '../app/conversations.ts'
import { usePoll } from './api.ts'
import { Button, Pill, Tag } from './controls.tsx'
import { useAction, usePanel } from './provider.tsx'
import { Hint, LoadState, When } from './widgets.tsx'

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
  </li>
}

export function ConversationListPage({ filter }: { filter: ConversationFilter }) {
  const { t, call, navigate } = usePanel()
  const [offset, setOffset] = useState(0)
  const { data, error, reload } = usePoll(() => call('GET conversations', { query: { filter, offset } }), [call, filter, offset])
  return <>
    <div className="dt-filters">
      {CONVERSATION_FILTERS.map(value => <Pill key={value} active={value === filter}
        onClick={() => navigate({ page: 'conversations', query: { filter: value } }, true)}>{t(`conversationFilter.${value}`)}</Pill>)}
    </div>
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
