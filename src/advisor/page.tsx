import { useEffect, useState } from 'react'
import type { ModelProviderGroup } from '@deepseek-ai/dsh-api-session-controller/types'
import type { ConfigPageForm } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { Button } from '../client/controls.tsx'
import { Field, Fields } from '../client/settings-kit.tsx'
import type { T } from '../client/text.ts'
import type { Route } from './index.ts'

type Catalog = readonly ModelProviderGroup[] | null

/** DSH owns the profile, revision fence and model catalog. The session's own model is never edited here. */
export function AdvisorPage({ form, catalog, t }: { form?: ConfigPageForm; catalog: () => Promise<Catalog>; t: T }) {
  const [groups, setGroups] = useState<Catalog>()
  const [draft, setDraft] = useState<{ route: Route; revision?: number }>()
  const [status, setStatus] = useState<'busy' | 'saved' | 'error'>()
  const ready = form?.state.status === 'ready'
  useEffect(() => {
    if (!ready) return
    let live = true
    void catalog().then(value => { if (live) setGroups(value) }, () => { if (live) setGroups(null) })
    return () => { live = false }
  }, [ready, catalog])
  if (!form || form.state.status === 'unavailable') return <p className="dt-hint">{t('advisorEnable')}</p>
  if (!ready || groups === undefined) return <p className="dt-hint">{t('loading')}</p>
  const { value, writable, revision } = form.state
  const { provider, model } = draft?.route ?? (value?.advisor as Route) ?? { provider: '', model: '' }
  const group = groups?.find(item => item.id === provider)
  const available = group?.models.some(item => item.id === model)
  const valid = !provider && !model || available
  let catalogError: string | undefined
  if (!groups) catalogError = t('remoteModelsUnavailable')
  else if (!groups.length) catalogError = t('remoteNoModels')
  else if (model && !available) catalogError = t('advisorMissing')
  const busy = status === 'busy'
  function change(route: Route) {
    setDraft({ route, revision: draft?.revision ?? revision }); setStatus(undefined)
  }
  async function save() {
    if (!form || !writable || !draft || !valid || busy) return
    setStatus('busy')
    try {
      const accepted = await form.mutate([{ op: 'set', path: ['advisor'], value: { ...draft.route } }], draft.revision)
      if (accepted) setDraft(undefined)
      setStatus(accepted ? 'saved' : 'error')
    } catch { setStatus('error') }
  }
  return <form className="dt-form dt-block" onSubmit={event => { event.preventDefault(); void save() }}>
    <p className="dt-hint">{t('advisorHint')}</p>
    <Fields disabled={!writable || busy}>
      <div className="dt-grid2">
        <Field label={t('modelProvider')}><select className="dt-select" value={provider}
          onChange={event => change({ provider: event.target.value, model: '' })}>
          <option value="">{t('advisorOff')}</option>
          {provider && !group && <option disabled value={provider}>{provider}</option>}
          {groups?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></Field>
        <Field label={t('advisorModel')}><select className="dt-select" disabled={!group} value={model}
          onChange={event => change({ provider, model: event.target.value })}>
          <option value="">{t('remoteChooseModel')}</option>
          {model && !available && <option disabled value={model}>{model}</option>}
          {group?.models.map(item => <option key={item.id} value={item.id}>
            {item.name.toLowerCase() === item.id.toLowerCase() ? item.id : `${item.name} · ${item.id}`}</option>)}
        </select></Field>
      </div>
      <p className="dt-hint">{t('advisorScope')}</p>
      {!writable && <p className="dt-hint">{t('deploymentReadOnly')}</p>}
      {catalogError && <p className="dt-error" role="alert">{catalogError}</p>}
      <div className="dt-actions">
        <Button type="submit" variant="primary" disabled={!draft || !valid}>{t('save')}</Button>
        {draft && <Button onClick={() => { setDraft(undefined); setStatus(undefined) }}>{t('discard')}</Button>}
        {status === 'saved' && <span role="status">{t('saved')}</span>}
        {status === 'error' && <span role="alert" className="dt-error">{t('deploymentRefused')}</span>}
      </div>
    </Fields>
  </form>
}
