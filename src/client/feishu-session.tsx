/** Read-only Feishu task context in the native DSH conversation. */
import { useMemo } from 'react'
import { caller, usePoll } from './api.ts'
import { messages } from './provider.tsx'
import { fullTime, readableMarkers, valueLabel, type T } from './text.ts'
import STYLES from './feishu-session.css?raw'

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
  return sessionId.startsWith('worker-') ? <TaskCard key={sessionId} sessionId={sessionId} t={t} /> : null
}
