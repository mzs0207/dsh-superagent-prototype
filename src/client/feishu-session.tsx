/** Read-only Feishu task context in the native DSH conversation. */
import { useMemo, useState } from 'react'
import { caller, usePoll } from './api.ts'
import { messages } from './provider.tsx'
import { fullTime, readableMarkers, valueLabel, type T } from './text.ts'
import STYLES from './feishu-session.css?raw'
import { ActivityDetails } from './activity.tsx'

function ActivityDock({ sessionId, t }: { sessionId: string; t: T }) {
  const call = useMemo(() => caller(() => messages(t)), [t])
  const { data, error, reload } = usePoll(() => call('GET conversations/:id/activity', { id: sessionId }), [sessionId, call], 3000)
  const [busy, setBusy] = useState(false)
  const [rejected, setRejected] = useState<number>()
  if (!data || data.phase === 'completed' && !data.verifyWrite && !data.background) return null
  const { turn, start } = data
  const submit = async (action: 'continue' | 'dismiss') => {
    setBusy(true); setRejected(undefined)
    try {
      const response = await call('POST conversations/:id/checkpoint', { id: sessionId, body: { turn, start, action } })
      if (!response.accepted) setRejected(start)
      await reload()
    } catch { setRejected(start) } finally { setBusy(false) }
  }
  return <section className="dt-feishu-session">
    <style>{STYLES}</style>
    {error ? t('feishuSessionStale') : <ActivityDetails value={data} t={t} />}
    {!error && data.recoverable && <div className="dt-checkpoint">
      <span>{t(data.verifyWrite || data.writes ? 'checkpointRead' : 'checkpointLocal')}</span>
      <button type="button" disabled={busy} onClick={() => void submit('continue')}>{t('checkpointContinue')}</button>
      <button type="button" disabled={busy} onClick={() => void submit('dismiss')}>{t('checkpointDismiss')}</button>
      {rejected === start && <span role="alert">{t('checkpointRejected')}</span>}
    </div>}
  </section>
}

function TaskCard({ sessionId, t }: { sessionId: string; t: T }) {
  const call = useMemo(() => caller(() => messages(t)), [t])
  const { data, error } = usePoll(() => call('GET conversations/:id/feishu-task', { id: sessionId }), [sessionId])
  if (!data) return null
  const { report, question } = data
  return <section className="dt-feishu-session" aria-label={t('feishuSessionTask')}>
    <style>{STYLES}</style>
    <details open>
      <summary>{t('feishuSessionTask')}</summary>
      <div className="dt-feishu-session-body">
        <div className="dt-feishu-session-columns">
          <div><h3>{t('feishuSessionRequest')}</h3><p>{readableMarkers(t, data.request) || t('empty')}</p></div>
          <div><h3>{t('deliverySummary')}</h3>
            {report && <div className="dt-feishu-session-meta">{valueLabel(t, 'report', report.state)} · <time dateTime={report.at}>{fullTime(report.at, t('lang'))}</time></div>}
            <p>{report?.summary || t('feishuSessionNoReport')}</p>
          </div>
        </div>
        {question && question !== report?.summary && <div><h3>{t('deliveryHumanAction')}</h3><p>{question}</p></div>}
      </div>
      <div className="dt-feishu-session-meta">{t(error ? 'feishuSessionStale' : 'feishuSessionSteps')}</div>
    </details>
  </section>
}

/** Unmount the old card on session switches so its data cannot appear in another session. */
export function FeishuSessionDock({ sessionId, t }: { sessionId: string; t: T }) {
  return <>
    {sessionId.startsWith('worker-') && <TaskCard key={sessionId} sessionId={sessionId} t={t} />}
    <ActivityDock key={`turn:${sessionId}`} sessionId={sessionId} t={t} />
  </>
}
