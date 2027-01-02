/** Shared by the native conversation dock and the cross-workspace inbox. */
import type { Activity } from '../app/activity.ts'
import { usePoll } from './api.ts'
import { usePanel } from './provider.tsx'
import type { T } from './text.ts'
import { Hint, LoadState } from './widgets.tsx'

function duration(ms: number) {
  const seconds = Math.floor(ms / 1000)
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

export function ActivityDetails({ value: a, t }: { value: Activity; t: T }) {
  return <details className="dt-turn">
    <summary>{t(`activity.${a.phase}`)} {a.running && duration(a.phaseMs)} · {t('activityStep', { step: a.step })} · {duration(a.duration)}
      {a.model && ` · ${a.model}`}{a.consultations > 0 && ` · ${t('activityConsult', { n: a.consultations })}`}
      {a.queued > 0 && ` · ${t('activityQueue', { n: a.queued })}`}
      {a.background && ` · ${t('activityJobs', { n: a.background })}`}
      {a.tasks && ` · ${t('activityTasks', a.tasks)}`}
      {a.diagnosis && <strong> · {t(`activity.${a.diagnosis}`)}</strong>}
      {a.verifyWrite && <strong> · {t('activityUncertain')}</strong>}
    </summary>
    {a.duration > 0 && <div className="dt-turn-time" aria-hidden="true">
      {(['model', 'tools', 'waiting', 'other'] as const).map(item => <span key={item} style={{ flex: a.elapsed[item] }} />)}
    </div>}
    <div>{t('activityTiming', { model: duration(a.elapsed.model), tools: duration(a.elapsed.tools), waiting: duration(a.elapsed.waiting),
      tokens: a.tokens.toLocaleString(), missing: a.missing, retries: a.retries, repeats: a.repeats })}</div>
    {a.history.length > 0 && <ol>{a.history.map((item, i) => <li key={i}>{t(`activity.${item.phase}`)} · {t(`activityResult.${item.status}`)} · {duration(item.duration)}</li>)}</ol>}
  </details>
}

export function Efficiency() {
  const { t, call } = usePanel()
  const { data, error } = usePoll(() => call('GET optimization', { query: { since: new Date(Date.now() - 7 * 86_400_000).toISOString() } }), [call], 60_000)
  if (!data) return <LoadState error={error} loading={!error} />
  const a = data.advisor
  return <section className="dt-turn">
    {error && <LoadState loading={false} error={error} />}
    <strong>{t('activityWeek')}</strong>
    {a.turns === 0 ? <Hint>{t('activityNoSamples')}</Hint> : <>
    <p>{t('activityAnalysis', { n: a.turns, independent: a.independentCompleted, tracked: a.trackedCompleted, guided: a.guidedCompleted,
      passed: a.guidedPassRate == null ? '—' : `${Math.round(a.guidedPassRate * 100)}%`, checks: a.guidedChecks })}</p>
    <p>{t('activityUsage', { main: a.executorTokens.toLocaleString(), advisor: a.advisorTokens.toLocaleString(),
      intent: a.intentTokens.toLocaleString(), missing: a.executorMissing + a.advisorMissing + a.intentMissing })}</p>
    <Hint>{t('activityCaveat')}</Hint>
    </>}
  </section>
}
