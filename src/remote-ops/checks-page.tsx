import { useState } from 'react'
import { Button, Input, Tag } from '../client/controls.tsx'
import { Field, Fields } from '../client/settings-kit.tsx'
import type { T } from '../client/text.ts'
import { Hint } from '../client/widgets.tsx'
import type { RemoteApi, RemoteRequest } from './api.ts'
import type { ManagedEnvironment, ManagedView } from './managed-types.ts'
import type { Inspection, SavedCheck } from './inspections.ts'
import { parseFrequency } from './frequency.ts'

type Request = <K extends keyof RemoteApi>(route: K, input: RemoteRequest<K>) => Promise<RemoteApi[K]['response']>
type Result = RemoteApi['POST remote/checks/run']['response']

function Target({ env, t, plan, change }: { env: ManagedEnvironment; t: T; plan: Inspection; change: (plan: Inspection) => void }) {
  const databases = (env.resources ?? []).flatMap(db => db.type !== 'postgresql' ? [] : [db.database, ...db.additionalDatabases ?? []]
    .map(database => ({ database, resource: db.id, label: `${db.name} / ${database}` })))
  return <div className="dt-form">
    <strong>{env.name} {env.production && <Tag tone="warning">{t('remoteProduction')}</Tag>}</strong>
    <Field label={t('checkServer')}><select className="dt-select" value={plan.server ?? ''}
      onChange={e => change({ environment: env.id, server: e.target.value || undefined })}>
      <option value="">{t('checkAll')}</option>
      {env.hosts.map(host => <option key={host.id} value={host.id} disabled={!host.hostKeyFingerprint}>{host.name}</option>)}
    </select></Field>
    {plan.server && <>
      <Field label={t('checkContainer')}><Input value={plan.container ?? ''} maxLength={200}
        onChange={e => change({ ...plan, container: e.target.value || undefined, path: undefined })} /></Field>
      {plan.container && <Field label={t('checkPath')}><Input value={plan.path ?? ''} maxLength={4096}
        onChange={e => change({ ...plan, path: e.target.value || undefined })} /></Field>}
      {!!databases.length && <Field label={t('checkMigration')}><select className="dt-select"
        value={databases.findIndex(d => d.resource === plan.resource && d.database === plan.database)}
        onChange={e => { const db = databases[Number(e.target.value)]; change({ ...plan, resource: db?.resource, database: db?.database }) }}>
        <option value={-1}>—</option>{databases.map((db, i) => <option key={i} value={i}>{db.label}</option>)}
      </select></Field>}
    </>}
  </div>
}

function Evidence({ t, result }: { t: T; result: Result }) {
  const { left, right, comparison } = result
  return <div className="dt-form">
    <div>{new Date(left.at).toLocaleString()} {right && ` / ${new Date(right.at).toLocaleString()}`} · {t(left.ok && (!right || right.ok) ? 'checkClear' : 'checkAlert')}</div>
    <div className="dt-check-grid"><table><thead><tr><th>{t('checkItem')}</th><th>{t('checkCurrent')}</th>
      {right && <><th>{t('checkOther')}</th><th>{t('checkCompare')}</th></>}</tr></thead>
      <tbody>{comparison ? comparison.map((item, i) => <tr key={i}>
        <td>{item.target} {t(`check.${item.field}`)}</td><td>{item.left ?? '—'}</td><td>{item.right ?? '—'}</td>
        <td><Tag tone={item.state === 'equal' ? 'quiet' : 'warning'}>{t(`difference.${item.state}`)}</Tag></td>
      </tr>) : left.facts.map((fact, i) => <tr key={i}>
        <td>{fact.target} {t(`check.${fact.field}`)}</td><td>{fact.abnormal ? <Tag tone="warning">{fact.value ?? t('difference.unknown')}</Tag> : fact.value}</td>
      </tr>)}</tbody></table></div>
  </div>
}

function Schedule({ item, t, change }: {
  item: SavedCheck; t: T; change: (value: { frequency: string; feishu: boolean } | null) => void
}) {
  const [input, setInput] = useState('')
  const [feishu, setFeishu] = useState(false)
  const frequency = parseFrequency(input)
  const schedule = item.schedule
  if (schedule) return <div>
    <div>{t('checkNext', { frequency: schedule.frequency, time: new Date(schedule.next).toLocaleString() })} · {schedule.recipient ? 'Feishu' : t('checkLocal')}</div>
    {schedule.last && <div>{new Date(schedule.last).toLocaleString()} · {schedule.issues?.length
      ? <Tag tone="warning">{schedule.issues.join(', ')}</Tag> : t('checkClear')}</div>}
    {schedule.undeliverable && <Hint>{t('checkDeliveryFailed')}</Hint>}
    <Button size="sm" onClick={() => change(null)}>{t('checkOff')}</Button>
  </div>
  return <details>
    <summary>{t('checkSchedule')}</summary>
    <Field label={t('checkFrequency')}><Input value={input} onChange={e => setInput(e.target.value)} placeholder={t('checkFrequencyHint')} maxLength={160} /></Field>
    <label><input type="checkbox" checked={feishu} onChange={e => setFeishu(e.target.checked)} /> {t('checkFeishu')}</label>
    <div><Button size="sm" disabled={!frequency}
      onClick={() => { if (frequency) change({ frequency, feishu }) }}>{t('checkEnable', { frequency: frequency ?? '—' })}</Button></div>
  </details>
}

export function ChecksPage({ t, view, env, call, errorText }: {
  t: T; view: ManagedView; env: ManagedEnvironment; call: Request; errorText: (t: T, reason: unknown) => string
}) {
  const [plan, setPlan] = useState<Inspection>({ environment: env.id })
  const [against, setAgainst] = useState<Inspection>()
  const [name, setName] = useState('')
  const [items, setItems] = useState<SavedCheck[]>([])
  const [recent, setRecent] = useState<Inspection>()
  const [result, setResult] = useState<Result>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [remove, setRemove] = useState<string>()
  const other = view.environments.find(e => e.id === against?.environment)
  const run = async (action: () => Promise<void>) => {
    setBusy(true); setError(''); setResult(undefined)
    try { await action() } catch (err) { setError(errorText(t, err)) } finally { setBusy(false) }
  }
  const refresh = async () => {
    const data = await call('GET remote/checks', {})
    setItems(data.items); setRecent(data.recent.find(entry => entry.environment === env.id))
  }
  return <details className="dt-card dt-inspection" onToggle={e => { if (e.target === e.currentTarget && e.currentTarget.open) void run(refresh) }}>
    <summary className="dt-block-title">{t('checkTitle')}</summary>
    <Fields disabled={busy}>
      <Hint>{t('checkHint')}</Hint>
      {recent && <Button size="sm" onClick={() => { setPlan(recent); setResult(undefined) }}>{t('checkFromSession')}</Button>}
      {items.filter(item => item.plan.environment === env.id || !view.environments.some(e => e.id === item.plan.environment)).map(item =>
        <div key={item.id} className="dt-card dt-form">
          <strong>{item.name} · {item.plan.container ?? t('checkAll')}</strong>
          {item.plan.environment !== env.id && <Hint>{t('checkBinding')}</Hint>}
          <Schedule item={item} t={t} change={body => void run(async () =>
            setItems(await call('PUT remote/checks/:id/schedule', { id: item.id, body })))} />
          <div className="dt-actions">
            <Button size="sm" disabled={item.plan.environment !== env.id} onClick={() => void run(async () => {
              setPlan(item.plan); setAgainst(undefined); setResult({ left: await call('POST remote/checks/:id/run', { id: item.id }) })
            })}>{t('checkRepeat')}</Button>
            <Button size="sm" disabled={item.plan.environment !== env.id} onClick={() => { setPlan(item.plan); setResult(undefined) }}>{t('checkReuse')}</Button>
            <Button size="sm" onClick={() => remove !== item.id ? setRemove(item.id) : void run(async () => {
              setItems(await call('DELETE remote/checks/:id', { id: item.id })); setRemove(undefined)
            })}>{t(remove === item.id ? 'remoteDeleteConfirm' : 'remove')}</Button>
            {remove === item.id && <Button size="sm" onClick={() => setRemove(undefined)}>{t('cancel')}</Button>}
          </div>
        </div>)}
      <Target env={env} t={t} plan={plan} change={next => { setPlan(next); setResult(undefined) }} />
      <Field label={t('checkOther')}><select className="dt-select" value={against?.environment ?? ''}
        onChange={e => { setAgainst(e.target.value ? { environment: e.target.value } : undefined); setResult(undefined) }}>
        <option value="">—</option>{view.environments.filter(e => e.id !== env.id && e.hosts.length).map(e => <option key={e.id} value={e.id}>{e.name}</option>)}
      </select></Field>
      {against && other && <Target env={other} t={t} plan={against} change={next => { setAgainst(next); setResult(undefined) }} />}
      {!against && <Field label={t('checkName')}><Input value={name} maxLength={80} onChange={e => setName(e.target.value)} /></Field>}
      <div className="dt-actions">
        <Button variant="primary" onClick={() => void run(async () => setResult(await call('POST remote/checks/run', { body: { plan, against, revision: view.revision } })))}>
          {t(against ? 'checkCompare' : 'checkRun')}</Button>
        {!against && <Button disabled={!name.trim()} onClick={() => void run(async () => {
          await call('POST remote/checks', { body: { plan, name, revision: view.revision } }); setName(''); await refresh()
        })}>{t('checkSave')}</Button>}
      </div>
    </Fields>
    {busy && <Hint>{t('remotePending')}</Hint>}
    {error && <p className="dt-error" role="alert">{error}</p>}
    {result && <Evidence result={result} t={t} />}
  </details>
}
