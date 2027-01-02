/** Environment inventory management; credential inputs are cleared on submission or unmount. */
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { QRCodeSVG } from 'qrcode.react'
import type { ConnectionTest, HostKeyProbe, HostWrite, ManagedEnvironment, ManagedHost, ManagedResource,
  ManagedView, RecordTransfer, ResourceAction, ResourceWrite } from './managed-types.ts'
import { Button, Icon, Input, Tag } from '../client/controls.tsx'
import { Field, Fields } from '../client/settings-kit.tsx'
import type { T } from '../client/text.ts'
import { Hint, Section } from '../client/widgets.tsx'
import { isWebsiteAddress, MAX_DATABASE_NAME_LENGTH, MAX_DATABASES, MAX_PRIVATE_KEY_LENGTH, REMOTE_API, resourceLoginChanged,
  WEBSITE_SYSTEMS, type RemoteApi, type RemoteRequest, type WebsiteSystem } from './api.ts'
import type { CatalogResource, CatalogWrite } from './catalog-types.ts'
import type { ProjectSummaryView } from './project-refresh.ts'
import type { ImportPreview } from './portable.ts'
import { ChecksPage } from './checks-page.tsx'

/** HTTP status only: never read or relay untrusted error bodies from a credential-submitting request. */
class RemoteRequestError extends Error { constructor(readonly status: number) { super('Environment management request failed') } }

async function call<K extends keyof RemoteApi>(route: K, ...[request]: {} extends RemoteRequest<K> ? [request?: RemoteRequest<K>] : [request: RemoteRequest<K>])
  : Promise<RemoteApi[K]['response']> {
  const [method, pattern] = route.split(' ') as [string, string]
  const values = (request ?? {}) as Record<string, unknown>
  const path = pattern.replace(/:(\w+)/g, (_match, name: string) => encodeURIComponent(String(values[name])))
  const response = await fetch(`${REMOTE_API}${path}`, { method, headers: { 'x-orchestrator-request': '1',
    ...values.body === undefined ? {} : { 'content-type': 'application/json' } },
  ...values.body === undefined ? {} : { body: JSON.stringify(values.body) } })
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined)
    const missingRoute = response.status === 404 && !response.headers.get('content-type')?.startsWith('application/json')
    throw new RemoteRequestError(missingRoute ? 0 : response.status)
  }
  return response.json()
}

const Language = createContext<T>(key => key)

type Commit = (write: () => Promise<ManagedView>, select?: string) => Promise<boolean>
interface Actions { commit: Commit; disabled: boolean; conflict: () => void }
interface CardActions { onEdit: () => void; onTransfer?: () => void }
const lines = (value: string) => value.split(/\r?\n/).map(item => item.trim()).filter(Boolean)
// Never reflect server error bodies: even a faulty server must not echo a submitted password into the UI/toasts.
const failureText = (t: T, failure: unknown) => t(failure instanceof RemoteRequestError && failure.status === 409 ? 'remoteConflict'
  : failure instanceof RemoteRequestError && failure.status === 400 ? 'remoteInvalid'
    : failure instanceof RemoteRequestError && failure.status === 404 ? 'remoteMissing' : 'remoteFailed')

function DeleteInline({ name, environment, disabled, remove }: {
  name: string; environment?: boolean; disabled: boolean; remove: () => Promise<boolean>
}) {
  const t = useContext(Language)
  const [open, setOpen] = useState(false)
  return open ? <div className="dt-remote-confirm" role="group" aria-label={t('remoteDeleteConfirm')}>
    <p className="dt-hint">{t(environment ? 'remoteDeleteEnvironmentHint' : 'remoteDeleteResourceHint', { name })}</p>
    <div className="dt-actions">
      <Button variant="outline" size="sm" disabled={disabled} onClick={() => { void remove() }}>{t('remoteDeleteConfirm')}</Button>
      <Button size="sm" disabled={disabled} onClick={() => setOpen(false)}>{t('cancel')}</Button>
    </div>
  </div> : <Button size="sm" icon={<Icon name="trash" size={14} />} disabled={disabled}
    onClick={() => setOpen(true)}>{t('remove')}</Button>
}

function RecordTransferEditor({ record, environment, environments, revision, actions, onCancel }: {
  record: Pick<ManagedResource | ManagedHost | CatalogResource, 'id' | 'name' | 'type'>
  environment: ManagedEnvironment; environments: ManagedEnvironment[]; revision: number; actions: Actions; onCancel: () => void
}) {
  const t = useContext(Language)
  const [mode, setMode] = useState<RecordTransfer['mode']>('copy')
  const [destination, setDestination] = useState('')
  const targets = environments.filter(item => item.id !== environment.id)
  const target = targets.find(item => item.id === destination)
  const credentialResource = record.type === 'postgresql' || record.type === 'website-account'
  const catalog = catalogTypes.some(type => type === record.type)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!target || actions.disabled) return
    void actions.commit(() => call('POST remote/environments/:environment/records/:resource/transfer', {
      environment: environment.id, resource: record.id, body: { revision, mode, destination },
    }), destination)
  }
  return <form className="dt-form dt-card" aria-label={t('remoteTransfer')} onSubmit={submit}>
    <Fields disabled={actions.disabled}>
      <h3 className="dt-block-title">{t('remoteTransferRecord', { name: record.name })}</h3>
      <Field label={t('remoteTransferMode')}><select className="dt-select" value={mode}
        onChange={event => setMode(event.target.value === 'move' ? 'move' : 'copy')}>
        <option value="copy">{t('remoteTransferCopy')}</option>
        <option value="move">{t('remoteTransferMove')}</option>
      </select></Field>
      <Field label={t('remoteTransferDestination')}><select className="dt-select" required value={destination}
        onChange={event => setDestination(event.target.value)}>
        <option disabled value="">{t('remoteTransferChoose')}</option>
        {targets.map(item => <option key={item.id} value={item.id}>{item.name}{item.production ? ` · ${t('remoteProduction')}` : ''}</option>)}
      </select></Field>
      <Hint>{t(mode === 'copy' ? 'remoteTransferCopyHint' : 'remoteTransferMoveHint')}</Hint>
      {!catalog && <Hint>{t('remoteTransferCredentialHint')}</Hint>}
      {credentialResource && <Hint>{t('remoteTransferWorkerHint')}</Hint>}
      {record.type === 'project' && mode === 'copy' && <Hint>{t('remoteTransferProjectHint')}</Hint>}
      {target && (environment.production || target.production) && <p className="dt-banner">{t('remoteTransferProductionHint')}</p>}
      {target && catalog && (environment.shared || target.shared) && <p className="dt-banner">{t('remoteTransferSharedHint')}</p>}
      <div className="dt-actions">
        <Button type="submit" variant="primary" disabled={!target}>{t(mode === 'copy' ? 'remoteTransferConfirmCopy' : 'remoteTransferConfirmMove')}</Button>
        <Button onClick={onCancel}>{t('cancel')}</Button>
      </div>
    </Fields>
  </form>
}

function EnvironmentEditor({ environment, revision, actions, onCancel }: {
  environment?: ManagedEnvironment; revision: number; actions: Actions; onCancel: () => void
}) {
  const t = useContext(Language)
  const [name, setName] = useState(environment?.name ?? '')
  const [aliases, setAliases] = useState(environment?.aliases.join('\n') ?? '')
  const [production, setProduction] = useState(environment?.production ?? false)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (actions.disabled) return
    const body = { revision, name, aliases: lines(aliases), production }
    void actions.commit(() => environment ? call('PUT remote/environments/:environment', { environment: environment.id, body })
      : call('POST remote/environments', { body }), environment ? undefined : 'new')
  }
  return <form className="dt-form dt-card" aria-label={t(environment ? 'remoteEditEnvironment' : 'remoteAddEnvironment')} onSubmit={submit}>
    <Fields disabled={actions.disabled}>
      <h3 className="dt-block-title">{t(environment ? 'remoteEditEnvironment' : 'remoteAddEnvironment')}</h3>
      <Field label={t('remoteEnvironmentName')}><Input required maxLength={100} value={name}
        onChange={event => setName(event.target.value)} /></Field>
      <Field label={t('remoteAliases')} note={t('remoteOnePerLine')}><textarea className="dt-textarea" rows={2} value={aliases}
        onChange={event => setAliases(event.target.value)} /></Field>
      <label className="dt-remote-check"><input type="checkbox" checked={production}
        onChange={event => setProduction(event.target.checked)} />{t('remoteProduction')}</label>
      <div className="dt-actions"><Button type="submit" variant="primary">{t('save')}</Button>
        <Button onClick={onCancel}>{t('cancel')}</Button></div>
    </Fields>
  </form>
}

function PrivateKeyFields({ id, label, required }: { id?: string; label?: string; required: boolean }) {
  const t = useContext(Language)
  const fields = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const inputs = fields.current?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')
    return () => inputs?.forEach(input => { input.value = ''; input.defaultValue = '' })
  }, [])
  return <div ref={fields} className="dt-form">
    <Field label={label ?? t('remotePrivateKey')} note={t(required ? 'remotePrivateKeyPaste' : 'remotePrivateKeyKeep')}>
      <textarea className="dt-textarea dt-mono" name={id ? `${id}:key` : 'privateKey'} rows={4} required={required}
        maxLength={MAX_PRIVATE_KEY_LENGTH} autoComplete="off" spellCheck={false} autoCapitalize="off" />
    </Field>
    <Field label={t('remoteKeyPassphrase')} note={t('remoteKeyPassphraseHint')}>
      <Input name={id ? `${id}:passphrase` : 'passphrase'} type="password" maxLength={4096} autoComplete="new-password" />
    </Field>
  </div>
}

function HostEditor({ host, environment, revision, actions, onCancel }: {
  host?: ManagedHost; environment: string; revision: number; actions: Actions; onCancel: () => void
}) {
  const t = useContext(Language)
  const [name, setName] = useState(host?.name ?? '')
  const [notes, setNotes] = useState(host?.notes ?? '')
  const [address, setAddress] = useState(host?.host ?? '')
  const [port, setPort] = useState(String(host?.port ?? 22))
  const [username, setUsername] = useState(host?.username ?? '')
  const [auth, setAuth] = useState<ManagedHost['auth']>(host?.auth ?? 'password')
  const form = useRef<HTMLFormElement>(null)
  useEffect(() => {
    const input = form.current?.querySelector<HTMLInputElement>('input[name="password"]')
    return () => { if (input) { input.value = ''; input.defaultValue = '' } }
  }, [auth])
  const needsCredential = host?.auth !== auth
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (actions.disabled) return
    const form = event.currentTarget
    const data = new FormData(form)
    const password = String(data.get('password') ?? '')
    const privateKey = String(data.get('privateKey') ?? '').trim()
    const passphrase = String(data.get('passphrase') ?? '')
    if (needsCredential && !(auth === 'password' ? password : privateKey)) return
    const body: HostWrite = { revision, name, host: address, port: Number(port), username, auth,
      ...(notes || host?.notes ? { notes } : {}), ...(password && { password }), ...(privateKey && { privateKey }),
      ...(passphrase && { passphrase }) }
    // Clear only credentials; non-secret fields must survive a rejected request.
    form.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[name="password"], [name="privateKey"], [name="passphrase"]')
      .forEach(input => { input.value = '' })
    void actions.commit(() => host ? call('PUT remote/environments/:environment/hosts/:host', { environment, host: host.id, body })
      : call('POST remote/environments/:environment/hosts', { environment, body }))
  }
  return <form ref={form} className="dt-form dt-card" aria-label={t(host ? 'remoteEditHost' : 'remoteAddHost')} onSubmit={submit}
    autoComplete="off">
    <Fields disabled={actions.disabled}>
      <h3 className="dt-block-title">{t(host ? 'remoteEditHost' : 'remoteAddHost')}</h3>
      <Field label={t('remoteHostName')}><Input required maxLength={100} value={name} onChange={event => setName(event.target.value)} /></Field>
      <div className="dt-remote-endpoint">
        <Field label={t('remoteAddress')}><Input required maxLength={253} spellCheck={false} value={address}
          onChange={event => setAddress(event.target.value)} /></Field>
        <Field label={t('remotePort')}><Input required type="number" min={1} max={65535} step={1} value={port}
          onChange={event => setPort(event.target.value)} /></Field>
      </div>
      <Field label={t('remoteUsername')}><Input required maxLength={100} autoComplete="off" spellCheck={false} value={username}
        onChange={event => setUsername(event.target.value)} /></Field>
      <Field label={t('remoteAuthMethod')}>
        <select className="dt-select" value={auth} onChange={event => setAuth(event.target.value === 'private-key' ? 'private-key' : 'password')}>
          <option value="password">{t('remotePassword')}</option>
          <option value="private-key">{t('remotePrivateKey')}</option>
        </select>
      </Field>
      {auth === 'password' ? <Field label={t('remotePassword')} note={t(needsCredential ? 'remotePasswordRequired' : 'remotePasswordKeep')}>
        <Input name="password" type="password" required={needsCredential} maxLength={4096} autoComplete="new-password" />
      </Field> : <PrivateKeyFields required={needsCredential} />}
      <Field label={t('remoteNotes')} note={t('remoteNotesHint')}><textarea className="dt-textarea" maxLength={2000}
        value={notes} onChange={event => setNotes(event.target.value)} /></Field>
      <Hint>{t('remoteCredentialHint')}</Hint>
      <div className="dt-actions"><Button type="submit" variant="primary">{t('save')}</Button><Button onClick={onCancel}>{t('cancel')}</Button></div>
    </Fields>
  </form>
}

function HostCard({ host, environment, revision, actions, onEdit, onTransfer }: CardActions & {
  host: ManagedHost; environment: string; revision: number; actions: Actions
}) {
  const t = useContext(Language)
  const [probe, setProbe] = useState<HostKeyProbe>()
  const [verified, setVerified] = useState(false)
  const [expired, setExpired] = useState(false)
  const [result, setResult] = useState<ConnectionTest>()
  const [error, setError] = useState<string>()
  const [pending, setPending] = useState(false)
  const live = useRef(true)
  const running = useRef(false)
  useEffect(() => { live.current = true; return () => { live.current = false } }, [])
  useEffect(() => {
    if (!probe) return
    const remaining = Date.parse(probe.expiresAt) - Date.now()
    setExpired(!Number.isFinite(remaining) || remaining <= 0)
    if (!Number.isFinite(remaining) || remaining <= 0) return
    const timer = setTimeout(() => setExpired(true), remaining)
    return () => clearTimeout(timer)
  }, [probe])
  const run = async (request: () => Promise<void>) => {
    if (running.current || actions.disabled) return
    running.current = true; setPending(true); setError(undefined)
    try { await request() }
    catch (failure) {
      if (live.current) {
        setError(failureText(t, failure))
        if (failure instanceof RemoteRequestError && failure.status === 409) actions.conflict()
      }
    } finally { if (live.current) setPending(false); running.current = false }
  }
  const params = { environment, host: host.id, body: { revision } }
  const disabled = actions.disabled || pending
  return <article className="dt-card dt-remote-host" aria-label={host.name}>
    <div className="dt-card-head"><div className="dt-row-main"><h3 className="dt-block-title">{host.name}</h3>
      <span className="dt-hint dt-mono">{host.username}@{host.host}:{host.port}</span></div>
      <div className="dt-actions"><Tag>{t('remoteLinux')}</Tag><Tag>{t(host.auth === 'private-key' ? 'remotePrivateKey' : 'remotePassword')}</Tag></div></div>
    {host.notes && <Hint>{host.notes}</Hint>}
    <Hint>{t('remoteFingerprint')}</Hint>
    <code className="dt-mono">{host.hostKeyFingerprint ?? t('remoteUntrusted')}</code>
    <Fields disabled={disabled}>
      <div className="dt-actions">
        <Button size="sm" variant="outline" onClick={() => { void run(async () => {
          setProbe(undefined); setVerified(false); setResult(undefined)
          const value = await call('POST remote/environments/:environment/hosts/:host/probe', params)
          if (live.current) { setProbe(value); setExpired(Date.parse(value.expiresAt) <= Date.now()) }
        }) }}>{t('remoteProbe')}</Button>
        <Button size="sm" variant="outline" disabled={!host.hostKeyFingerprint} onClick={() => { void run(async () => {
          setResult(undefined)
          const value = await call('POST remote/environments/:environment/hosts/:host/test', params)
          if (live.current) setResult(value)
        }) }}>{t('remoteTest')}</Button>
        <Button size="sm" onClick={onEdit}>{t('remoteEditHost')}</Button>
        {onTransfer && <Button size="sm" onClick={onTransfer}>{t('remoteTransfer')}</Button>}
        <DeleteInline name={host.name} disabled={disabled} remove={() => actions.commit(() => call(
          'DELETE remote/environments/:environment/hosts/:host', params))} />
      </div>
      {probe && <div className="dt-remote-trust" role="group" aria-label={t('remoteReviewFingerprint')}>
        <Hint>{t('remoteVerifyHint')}</Hint><code className="dt-mono">{probe.fingerprint}</code>
        <Hint>{t('remoteProbeExpires', { time: probe.expiresAt })}</Hint>
        {expired && <p className="dt-error" role="status">{t('remoteProbeExpired')}</p>}
        <label className="dt-remote-check"><input type="checkbox" disabled={expired} checked={verified}
          onChange={event => setVerified(event.target.checked)} />{t('remoteVerified')}</label>
        <Button size="sm" variant="primary" disabled={!verified || expired} onClick={() => {
          const deadline = Date.parse(probe.expiresAt)
          if (!verified || !Number.isFinite(deadline) || deadline <= Date.now()) { setExpired(true); return }
          void actions.commit(() => call('POST remote/environments/:environment/hosts/:host/trust', {
            environment, host: host.id, body: { revision, token: probe.token } }))
        }}>{t('remoteTrust')}</Button>
      </div>}
    </Fields>
    {pending && <p className="dt-hint" role="status">{t('remotePending')}</p>}
    {error && <p className="dt-error" role="alert">{error}</p>}
    {result && <p className={result.ok === true ? 'dt-hint' : 'dt-error'} role="status">{t(result.ok === true
      ? 'remoteTestOk' : 'remoteTestFailed', { duration: result.durationMs })}</p>}
  </article>
}

function ResourceEditor({ type, resource, environment, revision, actions, onCancel }: {
  type: ManagedResource['type']; resource?: ManagedResource; environment: string; revision: number; actions: Actions; onCancel: () => void
}) {
  const t = useContext(Language), form = useRef<HTMLFormElement>(null)
  const originFeedback = useId(), passwordFeedback = useId()
  const [invalidOrigin, setInvalidOrigin] = useState(false)
  const [passwordMissing, setPasswordMissing] = useState(false)
  const pg = resource?.type === 'postgresql' ? resource : undefined
  const web = resource?.type === 'website-account' ? resource : undefined
  const [system, setSystem] = useState<WebsiteSystem>(web?.system ?? 'oms')
  const [termsAccepted, setTermsAccepted] = useState(web?.communityTermsAccepted === true)
  useEffect(() => {
    const input = form.current?.querySelector<HTMLInputElement>('input[type="password"]')
    return () => { if (input) { input.value = ''; input.defaultValue = '' } }
  }, [])
  const title = resource ? 'remoteEditResource' : type === 'postgresql' ? 'remoteAddPostgres' : 'remoteAddWebsite'
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (actions.disabled) return
    if (type === 'website-account') {
      const origin = event.currentTarget.elements.namedItem('origin') as HTMLInputElement
      if (!isWebsiteAddress(origin.value, system)) {
        setInvalidOrigin(true)
        origin.focus()
        return
      }
    }
    const data = new FormData(event.currentTarget)
    const field = (name: string) => String(data.get(name) ?? '')
    const password = field('password')
    const databases = type === 'postgresql' ? [...new Set(lines(field('database')))] : []
    if (type === 'postgresql' && (!databases.length || databases.length > MAX_DATABASES
      || databases.some(name => name.length > MAX_DATABASE_NAME_LENGTH))) {
      const list = event.currentTarget.elements.namedItem('database') as HTMLTextAreaElement
      list.setCustomValidity(t('remoteDbNamesInvalid', { count: MAX_DATABASES, length: MAX_DATABASE_NAME_LENGTH }))
      list.reportValidity()
      return
    }
    const fields = { revision, name: field('name'), username: field('username'), notes: field('notes'),
      allowWorker: data.has('allowWorker'), ...(password ? { password } : {}) }
    const body = (type === 'postgresql'
      ? { ...fields, type, host: field('host'), port: Number(field('port')), database: databases[0]!,
          ...(databases.length > 1 && { additionalDatabases: databases.slice(1) }), tls: data.has('tls'), ca: field('ca') }
      : { ...fields, type, system, origin: field('origin'),
          ...(system === 'community' && termsAccepted ? { communityTermsAccepted: true } : {}) }) satisfies ResourceWrite
    const input = event.currentTarget.elements.namedItem('password') as HTMLInputElement
    if (!password && resource && resourceLoginChanged(resource, body)) {
      setPasswordMissing(true)
      input.focus()
      return
    }
    input.value = ''
    void actions.commit(() => resource ? call('PUT remote/environments/:environment/resources/:resource', { environment, resource: resource.id, body })
      : call('POST remote/environments/:environment/resources', { environment, body }))
  }
  return <form ref={form} className="dt-form dt-card" aria-label={t(title)} onSubmit={submit}
    onChange={() => { if (passwordMissing) setPasswordMissing(false) }} autoComplete="off">
    <Fields disabled={actions.disabled}>
      <h3 className="dt-block-title">{t(title)} <Tag>{t(type === 'postgresql' ? 'remotePostgres' : 'remoteWebsite')}</Tag></h3>
      <Field label={t('remoteResourceName')}><Input name="name" required maxLength={100} defaultValue={resource?.name} /></Field>
      {type === 'postgresql' ? <>
        <div className="dt-remote-endpoint">
          <Field label={t('remoteAddress')}><Input name="host" required maxLength={253} defaultValue={pg?.host} /></Field>
          <Field label={t('remoteDbPort')}><Input name="port" type="number" required min={1} max={65535} defaultValue={pg?.port ?? 5432} /></Field>
        </div>
        <Field label={t('remoteDbName')} note={t('remoteDbNamesHint')}>
          <textarea className="dt-textarea" name="database" rows={3} required spellCheck={false}
            maxLength={MAX_DATABASES * (MAX_DATABASE_NAME_LENGTH + 1) - 1}
            defaultValue={pg && [pg.database, ...pg.additionalDatabases ?? []].join('\n')}
            onChange={event => event.currentTarget.setCustomValidity('')} />
        </Field>
        <Field label={t('remoteDbUsername')}><Input name="username" required maxLength={100} defaultValue={pg?.username} /></Field>
        <label className="dt-remote-check"><input type="checkbox" name="tls" defaultChecked={pg?.tls ?? false} />{t('remoteDbTls')}</label>
        <Hint>{t('remoteDbTlsHint')}</Hint>
        <Field label={t('remoteDbCa')}><textarea className="dt-textarea" name="ca" rows={3} maxLength={32768} defaultValue={pg?.ca} /></Field>
      </> : <>
        <Field label={t('remoteWebsiteSystem')}>
          <select name="system" className="dt-input" value={system} onChange={event => {
            const next = WEBSITE_SYSTEMS.find(value => value === event.target.value)
            if (next) setSystem(next)
            setInvalidOrigin(false)
            setTermsAccepted(false)
          }}>
            {WEBSITE_SYSTEMS.map(value => <option key={value} value={value}>{t(`remoteSite.${value}`)}</option>)}
          </select>
        </Field>
        <Field label={t('remoteWebOrigin')} note={<span id={originFeedback} role={invalidOrigin ? 'alert' : undefined}
          className={invalidOrigin ? 'dt-error' : undefined}>{t(system === 'zentao' ? 'remoteZentaoAddressHint' : 'remoteWebOriginHint')}</span>}>
          <Input name="origin" type="url" required maxLength={250} defaultValue={web?.origin} aria-describedby={originFeedback}
            aria-invalid={invalidOrigin || undefined} onChange={() => { setInvalidOrigin(false); setTermsAccepted(false) }} />
        </Field>
        <Field label={t(system === 'zentao' ? 'remoteWebsiteUsername' : 'remoteWebUser')}>
          <Input name="username" type={system === 'zentao' ? 'text' : 'email'} required maxLength={254} defaultValue={web?.username} />
        </Field>
        {system === 'community' && <label className="dt-remote-check"><input type="checkbox" checked={termsAccepted}
          onChange={event => setTermsAccepted(event.target.checked)} />{t('remoteCommunityTerms')}</label>}
      </>}
      <Field label={t('remoteResourcePassword')} note={<span id={passwordFeedback} role={passwordMissing ? 'alert' : undefined}
        className={passwordMissing ? 'dt-error' : undefined}>{t(passwordMissing ? 'remoteResourcePasswordChange'
          : resource ? 'remoteResourcePasswordKeep' : 'remoteResourcePasswordRequired')}</span>}>
        <Input name="password" type="password" required={!resource} maxLength={4096} autoComplete="new-password"
          aria-describedby={passwordFeedback} aria-invalid={passwordMissing || undefined} />
      </Field>
      <Field label={t('remoteNotes')} note={t('remoteNotesHint')}><textarea className="dt-textarea" name="notes" rows={3} maxLength={2000}
        defaultValue={resource?.notes} /></Field>
      <label className="dt-remote-check"><input type="checkbox" name="allowWorker" defaultChecked={resource?.allowWorker} />{t('remoteAllowWorker')}</label>
      <div className="dt-actions"><Button type="submit" variant="primary">{t('save')}</Button><Button onClick={onCancel}>{t('cancel')}</Button></div>
    </Fields>
  </form>
}

function ResourceCard({ resource, environment, revision, actions, onEdit, onTransfer }: CardActions & {
  resource: ManagedResource; environment: ManagedEnvironment; revision: number; actions: Actions
}) {
  const t = useContext(Language)
  const [pending, setPending] = useState<ResourceAction>()
  const [result, setResult] = useState<ConnectionTest>()
  const [error, setError] = useState<string>()
  const [selected, setSelected] = useState<string>()
  const additionalDatabases = resource.type === 'postgresql' ? resource.additionalDatabases : undefined
  const database = resource.type === 'postgresql' && additionalDatabases
    ? selected && additionalDatabases.includes(selected) ? selected : resource.database
    : undefined
  const params = { environment: environment.id, resource: resource.id }
  const check = async (action: ResourceAction) => {
    if (pending || actions.disabled) return
    setPending(action); setError(undefined); setResult(undefined)
    try { setResult(await call('POST remote/environments/:environment/resources/:resource/check', {
      ...params, body: { revision, action, ...(database && { database }) },
    })) }
    catch (failure) {
      setError(failureText(t, failure))
      if (failure instanceof RemoteRequestError && failure.status === 409) actions.conflict()
    } finally { setPending(undefined) }
  }
  const disabled = actions.disabled || pending !== undefined
  const termsRequired = resource.type === 'website-account' && resource.system === 'community' && !resource.communityTermsAccepted
  return <article className="dt-card dt-remote-host" aria-label={resource.name}>
    <div className="dt-card-head"><div className="dt-row-main"><h3 className="dt-block-title">{resource.name}</h3>
      <span className="dt-hint dt-mono">{resource.type === 'postgresql'
        ? `${resource.host}:${resource.port} / ${[resource.database, ...resource.additionalDatabases ?? []].join(', ')}`
        : `${resource.origin} · ${resource.username}`}</span></div>
      <Tag>{resource.type === 'postgresql' ? t('remotePostgres') : t(`remoteSite.${resource.system}`)}</Tag></div>
    {resource.notes && <Hint>{resource.notes}</Hint>}
    {resource.type === 'postgresql' && additionalDatabases && <Field label={t('remoteDbCheckName')}>
      <select className="dt-select" value={database} disabled={disabled}
        onChange={event => { setSelected(event.target.value); setResult(undefined); setError(undefined) }}>
        {[resource.database, ...additionalDatabases].map(name => <option key={name} value={name}>{name}</option>)}
      </select>
    </Field>}
    <div className="dt-actions">
      {resource.type === 'postgresql' ? <Button size="sm" disabled={disabled}
        onClick={() => { void check('database') }}>{t('remoteTest')}</Button> : <>
        <Button size="sm" disabled={disabled || termsRequired} onClick={() => { void check('web') }}>{t('remoteTestWeb')}</Button>
        <Button size="sm" disabled={disabled} onClick={() => { void check('api') }}>{t('remoteTestApi')}</Button>
      </>}
      <Button size="sm" disabled={disabled} onClick={onEdit}>{t('remoteEditResource')}</Button>
      {onTransfer && <Button size="sm" disabled={disabled} onClick={onTransfer}>{t('remoteTransfer')}</Button>}
      <DeleteInline name={resource.name} disabled={disabled}
        remove={() => actions.commit(() => call('DELETE remote/environments/:environment/resources/:resource', { ...params, body: { revision } }))} />
    </div>
    {termsRequired && <Hint>{t('remoteCommunityTermsRequired')}</Hint>}
    {pending && <Hint>{t('remotePending')}</Hint>}
    {error && <p className="dt-error" role="alert">{error}</p>}
    {result && <p className={result.ok ? 'dt-hint' : 'dt-error'} role="status">{t(result.ok ? 'remoteTestOk' : 'remoteResourceTestFailed',
      { duration: result.durationMs })}</p>}
  </article>
}

const catalogTypes: CatalogResource['type'][] = ['project', 'project-relationship', 'person', 'team']
type ProjectChoice = { id: string; label: string }
const modelOptionLabel = ({ id, name }: { id: string; name: string }) => id === name ? id : `${name} (${id})`

function CatalogEditor({ type, resource, environment, revision, projects, actions, onCancel }: {
  type: CatalogResource['type']; resource?: CatalogResource; environment: string; revision: number
  projects: ProjectChoice[]; actions: Actions; onCancel: () => void
}) {
  const t = useContext(Language)
  const project = resource?.type === 'project' ? resource : undefined
  const relation = resource?.type === 'project-relationship' ? resource : undefined
  const person = resource?.type === 'person' ? resource : undefined
  const [semantic, setSemantic] = useState(!!project?.model)
  const [provider, setProvider] = useState(project?.model?.provider ?? '')
  const [model, setModel] = useState(project?.model?.model ?? '')
  const [catalog, setCatalog] = useState<RemoteApi['GET remote/models']['response'] | null>()
  useEffect(() => {
    if (!semantic) return
    let active = true
    void call('GET remote/models').then(groups => { if (active) setCatalog(groups) }, () => { if (active) setCatalog(null) })
    return () => { active = false }
  }, [semantic])
  const group = catalog?.find(item => item.id === provider)
  const savedProvider = project?.model?.provider
  const savedModel = savedProvider === provider ? project?.model?.model : undefined
  const incompleteModel = semantic && (!provider || !model)
  const [source, setSource] = useState(relation?.source ?? '')
  const [target, setTarget] = useState(relation?.target ?? '')
  const [members, setMembers] = useState(resource?.type === 'team' ? resource.members : [{ name: '', email: '' }])
  const title = t(resource ? 'remoteEditResource' : `remoteAddCatalog.${type}`)
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (actions.disabled || incompleteModel) return
    const data = new FormData(event.currentTarget)
    const field = (name: string) => String(data.get(name) ?? '')
    const base = { revision, name: field('name'), notes: field('notes') }
    let body: CatalogWrite
    switch (type) {
      case 'project': body = { ...base, type, localPath: field('localPath'), repository: field('repository'),
        ...(semantic && { model: { provider, model } }) }; break
      case 'project-relationship': body = { ...base, type, source, target, description: field('description') }; break
      case 'person': body = { ...base, type, position: field('position'), responsibility: field('responsibility') }; break
      case 'team': body = { ...base, type, members }; break
    }
    void actions.commit(() => resource ? call('PUT remote/environments/:environment/catalog/:resource', { environment, resource: resource.id, body })
      : call('POST remote/environments/:environment/catalog', { environment, body }))
  }
  return <form className="dt-form dt-card" aria-label={title} onSubmit={submit}>
    <Fields disabled={actions.disabled}>
      <h3 className="dt-block-title">{title}</h3>
      <Field label={t(type === 'person' ? 'remoteMemberName' : 'remoteResourceName')}>
        <Input name="name" required maxLength={100} defaultValue={resource?.name} />
      </Field>
      {type === 'project' && <>
        <Field label={t('remoteLocalPath')}><Input name="localPath" required maxLength={4096} defaultValue={project?.localPath} /></Field>
        <Field label={t('remoteRepositoryUrl')}><Input name="repository" required maxLength={2048} defaultValue={project?.repository} /></Field>
        <label className="dt-remote-check"><input type="checkbox" checked={semantic}
          onChange={event => setSemantic(event.target.checked)} />{t('remoteSemantic')}</label>
        {semantic && <>
          <Hint>{t('remoteSemanticHint')}</Hint>
          {catalog === undefined ? <Hint>{t('loading')}</Hint>
            : catalog === null ? <p className="dt-error" role="alert">{t('remoteModelsUnavailable')}</p>
              : !catalog.length && <Hint>{t('remoteNoModels')}</Hint>}
          <Field label={t('remoteModelProvider')}><select className="dt-select" required value={provider}
            disabled={!catalog?.length && !savedProvider} onChange={event => { setProvider(event.target.value); setModel('') }}>
            <option value="" disabled>{t('remoteChooseProvider')}</option>
            {savedProvider && !catalog?.some(item => item.id === savedProvider) &&
              <option value={savedProvider}>{t('remoteSavedModelOption', { id: savedProvider })}</option>}
            {catalog?.map(item => <option key={item.id} value={item.id}>{modelOptionLabel(item)}</option>)}
          </select></Field>
          <Field label={t('remoteModelId')}><select className="dt-select" required value={model}
            disabled={!group?.models.length && !savedModel} onChange={event => setModel(event.target.value)}>
            <option value="" disabled>{t('remoteChooseModel')}</option>
            {savedModel && !group?.models.some(item => item.id === savedModel) &&
              <option value={savedModel}>{t('remoteSavedModelOption', { id: savedModel })}</option>}
            {group?.models.map(item => <option key={item.id} value={item.id}>{modelOptionLabel(item)}</option>)}
          </select></Field>
        </>}
      </>}
      {type === 'project-relationship' && <>
        {projects.length < 2 && <Hint>{t('remoteRelationshipNeedsProjects')}</Hint>}
        <Field label={t('remoteRelationshipSource')}><select className="dt-input" required value={source} onChange={event => setSource(event.target.value)}>
          <option value="">—</option>
          {projects.filter(item => item.id !== target).map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select></Field>
        <Field label={t('remoteRelationshipTarget')}><select className="dt-input" required value={target} onChange={event => setTarget(event.target.value)}>
          <option value="">—</option>
          {projects.filter(item => item.id !== source).map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select></Field>
        <Field label={t('remoteRelationshipDescription')}><textarea className="dt-textarea" name="description" required maxLength={2000} defaultValue={relation?.description} /></Field>
      </>}
      {type === 'person' && <>
        <Field label={t('remotePosition')}><Input name="position" required maxLength={200} defaultValue={person?.position} /></Field>
        <Field label={t('remoteResponsibility')}><textarea className="dt-textarea" name="responsibility" required maxLength={3000} defaultValue={person?.responsibility} /></Field>
      </>}
      {type === 'team' && <>
        {members.map((member, index) => <div key={index} className="dt-card dt-form">
          <Field label={t('remoteMemberName')}><Input required maxLength={100} value={member.name}
            onChange={event => { const name = event.target.value; setMembers(list => list.map((item, i) => i === index ? { ...item, name } : item)) }} /></Field>
          <Field label={t('remoteMemberEmail')}><Input type="email" required maxLength={254} value={member.email}
            onChange={event => { const email = event.target.value; setMembers(list => list.map((item, i) => i === index ? { ...item, email } : item)) }} /></Field>
          <Button size="sm" disabled={members.length === 1} onClick={() => setMembers(list => list.filter((_, i) => i !== index))}>{t('remove')}</Button>
        </div>)}
        <Button size="sm" disabled={members.length >= 100} onClick={() => setMembers(list => [...list, { name: '', email: '' }])}>{t('remoteAddMember')}</Button>
      </>}
      <Field label={t('remoteNotes')} note={t('remoteNotesHint')}><textarea className="dt-textarea" name="notes" rows={3} maxLength={2000} defaultValue={resource?.notes} /></Field>
      <div className="dt-actions"><Button type="submit" variant="primary" disabled={incompleteModel}>{t('save')}</Button>
        <Button onClick={onCancel}>{t('cancel')}</Button></div>
    </Fields>
  </form>
}

function downloadFile(name: string, mime: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: mime }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function RepositorySummary({ environment, resource, disabled }: { environment: string; resource: string; disabled: boolean }) {
  const t = useContext(Language)
  const [state, setState] = useState<ProjectSummaryView>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  useEffect(() => {
    let mounted = true, poll: ReturnType<typeof setTimeout> | undefined
    const load = async () => {
      try {
        const status = await call('GET remote/environments/:environment/projects/:resource/summary', { environment, resource })
        if (!mounted) return
        setState(status)
        if (status.status === 'pending' || status.status === 'scanning') poll = setTimeout(() => { void load() }, 1500)
      } catch (failure) { if (mounted) setError(failureText(t, failure)) }
    }
    void load()
    return () => { mounted = false; clearTimeout(poll) }
  }, [environment, resource, t])
  const refresh = async () => {
    setBusy(true); setError(undefined)
    try { setState(await call('POST remote/environments/:environment/projects/:resource/summary', { environment, resource })) }
    catch (failure) { setError(failureText(t, failure)) }
    finally { setBusy(false) }
  }
  return <Section title={t('remoteSummary')} action={<Button size="sm" disabled={disabled || busy || !state || state.status === 'inactive'}
    onClick={() => { void refresh() }}>{t('remoteRefreshSummary')}</Button>}>
    {error && <p className="dt-error" role="alert">{error}</p>}
    <p className="dt-hint" role="status">{busy ? t('remoteSummary.scanning') : state ? t(`remoteSummary.${state.status}`) : t('loading')}</p>
    {state?.summary && <><p className="dt-mono">{state.summary.commit}</p>
      {(['overview', 'detail'] as const).map(key => <details key={key}>
        <summary>{t(key === 'overview' ? 'remoteOverview' : 'remoteDetail')}</summary>
        <pre className="dt-remote-markdown">{state.summary![key]}</pre>
        <Button size="sm" onClick={() => downloadFile(`${key}.md`, 'text/markdown;charset=utf-8', state.summary![key])}>{t('remoteDownloadMarkdown')}</Button>
      </details>)}
    </>}
  </Section>
}

function RelatedCode({ environment, resource }: { environment: string; resource: string }) {
  const t = useContext(Language)
  const [text, setText] = useState('')
  const [result, setResult] = useState<RemoteApi['POST remote/environments/:environment/projects/:resource/trace']['response']>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const search = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true); setError(''); setResult(undefined)
    try { setResult(await call('POST remote/environments/:environment/projects/:resource/trace', { environment, resource, body: { query: text } })) }
    catch (err) { setError(failureText(t, err)) } finally { setBusy(false) }
  }
  return <details><summary>{t('traceTitle')}</summary>
    <form className="dt-actions" onSubmit={search}>
      <Input aria-label={t('traceQuery')} placeholder={t('traceQuery')} value={text} minLength={2} maxLength={120} required disabled={busy}
        onChange={e => { setText(e.target.value); setResult(undefined) }} />
      <Button type="submit" size="sm" disabled={busy}>{t('traceTitle')}</Button>
    </form>
    {error && <p role="alert">{error}</p>}
    {result && <>
      {result.links.map((link, i) => <Hint key={i}>{result.projects.find(p => p.id === link.source)?.name} → {result.projects.find(p => p.id === link.target)?.name} · {link.description}</Hint>)}
      {result.projects.map(project => <div className="dt-card" key={project.id}>
        <strong>{project.environment} / {project.name} · {project.commit?.slice(0, 12) ?? t('traceUnavailable')}</strong>
        {project.commit && <p className="dt-mono">{project.files.join(' · ') || t('traceEmpty')}</p>}
        {project.truncated && <Hint>{t('traceLimit')}</Hint>}
        {project.overview && <details><summary>{t('remoteSummary')}</summary><pre>{project.overview}</pre></details>}
      </div>)}
      {result.truncated && <Hint>{t('traceLimit')}</Hint>}
    </>}
  </details>
}

function CatalogCard({ item, environment, revision, projects, actions, onEdit, onTransfer }: CardActions & {
  item: CatalogResource; environment: string; revision: number; projects: ProjectChoice[]; actions: Actions
}) {
  const t = useContext(Language)
  const [summary, setSummary] = useState(false)
  return <article className="dt-card dt-remote-host" aria-label={item.name}>
    <div className="dt-toolbar"><h3 className="dt-block-title">{item.name} <Tag>{t(`remoteCatalog.${item.type}`)}</Tag></h3>
      <div className="dt-actions">
        {item.type === 'project' && <Button size="sm" aria-expanded={summary} onClick={() => setSummary(value => !value)}>{t('remoteSummary')}</Button>}
        <Button size="sm" disabled={actions.disabled} onClick={onEdit}>{t('remoteEditResource')}</Button>
        {onTransfer && <Button size="sm" disabled={actions.disabled} onClick={onTransfer}>{t('remoteTransfer')}</Button>}
        <DeleteInline name={item.name} disabled={actions.disabled} remove={() => actions.commit(() => call(
          'DELETE remote/environments/:environment/catalog/:resource', { environment, resource: item.id, body: { revision } }))} />
      </div>
    </div>
    {item.type === 'project' && <><div className="dt-mono">{item.localPath}</div><p className="dt-mono">{item.repository}</p>
      <RelatedCode environment={environment} resource={item.id} />
      {summary && <RepositorySummary environment={environment} resource={item.id} disabled={actions.disabled} />}</>}
    {item.type === 'project-relationship' && <><div>{projects.find(project => project.id === item.source)?.label ?? item.source} → {projects.find(project => project.id === item.target)?.label ?? item.target}</div><p>{item.description}</p></>}
    {item.type === 'person' && <><div>{item.position}</div><p>{item.responsibility}</p></>}
    {item.type === 'team' && <ul className="dt-plain-list">{item.members.map(member => <li key={member.email}>{member.name} · {member.email}</li>)}</ul>}
    {item.notes && <Hint>{item.notes}</Hint>}
  </article>
}

function ProductionAuthenticator({ view, actions }: { view: ManagedView; actions: Actions }) {
  const t = useContext(Language)
  const [pending, setPending] = useState<RemoteApi['POST remote/authenticator/start']['response']>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()
  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(() => { setPending(undefined); setError(t('remoteTotpExpired')) }, Math.max(0, pending.expires - Date.now()))
    return () => clearTimeout(timer)
  }, [pending, t])
  if (view.productionTotpBound) return <div role="status"><Tag tone="success">{t('remoteTotpBound')}</Tag></div>

  const begin = async () => {
    setLoading(true); setError(undefined)
    try { setPending(await call('POST remote/authenticator/start', { body: { revision: view.revision } })) }
    catch (failure) { setError(failureText(t, failure)) }
    finally { setLoading(false) }
  }
  const bind = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!pending || actions.disabled) return
    const code = String(new FormData(event.currentTarget).get('code') ?? '')
    event.currentTarget.reset()
    setError(undefined)
    const body = { revision: view.revision, token: pending.token, code }
    if (await actions.commit(() => call('POST remote/authenticator/confirm', { body }))) setPending(undefined)
    else setError(t('remoteTotpInvalid'))
  }
  return <div className="dt-form">
    {!pending ? <div className="dt-actions">
      <Button size="sm" variant="outline" icon={<Icon name="shield" />} disabled={actions.disabled || loading}
        onClick={() => { void begin() }}>{t('remoteTotpStart')}</Button>
      <Hint>{t('remoteTotpRequired')}</Hint>
    </div> : <form className="dt-form dt-card" autoComplete="off" onSubmit={bind} aria-label={t('remoteTotpStart')}>
      <Fields disabled={actions.disabled}>
        <h3 className="dt-block-title">{t('remoteTotpStart')}</h3>
        <Hint>{t('remoteTotpInstructions')}</Hint>
        <QRCodeSVG value={pending.uri} title={t('remoteTotpStart')} size={228} marginSize={4} />
        <Field label={t('remoteTotpCode')}><Input name="code" type="password" inputMode="numeric" autoComplete="one-time-code"
          required minLength={6} maxLength={6} pattern="[0-9]{6}" /></Field>
        <div className="dt-actions">
          <Button type="submit" variant="primary">{t('remoteTotpConfirm')}</Button>
          <Button onClick={() => { setPending(undefined); setError(undefined) }}>{t('cancel')}</Button>
        </div>
      </Fields>
    </form>}
    {error && <p className="dt-error" role="alert">{error}</p>}
  </div>
}

function TransferConfiguration({ actions }: { actions: Actions }) {
  const t = useContext(Language)
  const [bundle, setBundle] = useState<unknown>()
  const [preview, setPreview] = useState<ImportPreview>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const inspect = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const file = new FormData(event.currentTarget).get('config')
    if (!(file instanceof File) || !file.size || file.size > 16 * 1024 * 1024) { setError(t('remoteInvalid')); return }
    setBusy(true); setError(undefined); setPreview(undefined); setBundle(undefined)
    try {
      const content: unknown = JSON.parse(await file.text())
      setPreview(await call('POST remote/import/preview', { body: { bundle: content } }))
      setBundle(content)
    } catch (failure) { setError(failure instanceof SyntaxError ? t('remoteInvalid') : failureText(t, failure)) }
    finally { setBusy(false) }
  }
  const apply = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!preview || actions.disabled) return
    const form = event.currentTarget
    const data = new FormData(form)
    const passwords = Object.fromEntries(preview.passwords.map(({ id }) => [id, String(data.get(id) ?? '')]))
    const privateKeys = Object.fromEntries((preview.privateKeys ?? []).map(({ id }) => [id,
      { privateKey: String(data.get(`${id}:key`) ?? '').trim(), passphrase: String(data.get(`${id}:passphrase`) ?? '') }]))
    form.reset()
    if (await actions.commit(() => call('POST remote/import', { body: { bundle, revision: preview.revision, passwords,
      ...(preview.privateKeys?.length && { privateKeys }) } }))) {
      setPreview(undefined); setBundle(undefined)
    }
  }
  const exportConfiguration = async () => {
    setBusy(true); setError(undefined)
    try { downloadFile('environment-resources.json', 'application/json', JSON.stringify(await call('GET remote/export'))) }
    catch (failure) { setError(failureText(t, failure)) }
    finally { setBusy(false) }
  }
  return <div className="dt-card dt-form">
    <Hint>{t('remoteImportHint')}</Hint>
    {error && <p className="dt-error" role="alert">{error}</p>}
    <form aria-label={t('remoteImport')} onSubmit={inspect}>
      <Fields disabled={actions.disabled || busy}>
        <Field label={t('remoteImportFile')}><Input name="config" type="file" accept=".json,application/json" required
          onChange={() => { setPreview(undefined); setBundle(undefined); setError(undefined) }} /></Field>
        <div className="dt-actions"><Button type="submit">{t('remoteImportPreview')}</Button>
          <Button onClick={() => { void exportConfiguration() }}>{t('remoteExport')}</Button></div>
      </Fields>
    </form>
    {preview && <form className="dt-form" onSubmit={apply} autoComplete="off">
      <Fields disabled={actions.disabled || busy}>
        <p role="status">{t('remoteImportCounts', { added: preview.added, unchanged: preview.unchanged })}</p>
        {preview.passwords.map(item => <Field key={item.id} label={`${t('remoteResourcePassword')} — ${item.environment} / ${item.name}`}>
          <Input name={item.id} type="password" required maxLength={4096} autoComplete="new-password" />
        </Field>)}
        {preview.privateKeys?.map(item => <PrivateKeyFields key={item.id} id={item.id} required
          label={`${t('remotePrivateKey')} — ${item.environment} / ${item.name}`} />)}
        <div className="dt-actions"><Button type="submit" variant="primary" disabled={!preview.added}>{t('remoteImportConfirm')}</Button>
          <Button onClick={() => { setPreview(undefined); setBundle(undefined) }}>{t('cancel')}</Button></div>
      </Fields>
    </form>}
  </div>
}

function EnvironmentPanel({ environment, revision, environments, actions }: {
  environment: ManagedEnvironment; revision: number; environments: ManagedEnvironment[]; actions: Actions
}) {
  const t = useContext(Language)
  const [editor, setEditor] = useState<string>()
  const [transferId, setTransferId] = useState<string>()
  const editingHost = environment.hosts.find(host => host.id === editor)
  const resources = environment.resources ?? []
  const editingResource = resources.find(resource => resource.id === editor)
  const resourceType = editingResource?.type ?? (editor === 'postgresql' || editor === 'website-account' ? editor : undefined)
  const catalog = environment.catalog ?? []
  const editingCatalog = catalog.find(item => item.id === editor)
  const catalogType = editingCatalog?.type ?? catalogTypes.find(type => type === editor)
  const transferRecord = environment.hosts.find(item => item.id === transferId) ?? resources.find(item => item.id === transferId)
    ?? catalog.find(item => item.id === transferId)
  const openTransfer = (id: string) => environments.length > 1 ? () => setTransferId(id) : undefined
  const editing = editor !== undefined || transferRecord !== undefined
  const projects = environments.flatMap(env => (env.catalog ?? []).filter(item => item.type === 'project')
    .map(item => ({ id: item.id, label: `${env.name} / ${item.name}` })))
  return <div className="dt-remote-main">
    {editor === 'environment' ? <EnvironmentEditor environment={environment} revision={revision} actions={actions}
      onCancel={() => setEditor(undefined)} /> : <Section title={environment.name}
      badge={environment.shared ? <Tag>{t('remoteShared')}</Tag> : environment.production ? <Tag tone="warning">{t('remoteProduction')}</Tag> : undefined}
      action={!environment.shared && <div className="dt-actions">
        <Button size="sm" disabled={actions.disabled || !!transferRecord} onClick={() => setEditor('environment')}>{t('remoteEditEnvironment')}</Button>
        <DeleteInline environment name={environment.name} disabled={actions.disabled} remove={() => actions.commit(() => call(
          'DELETE remote/environments/:environment', { environment: environment.id, body: { revision } }))} />
      </div>}>
      {!!environment.aliases.length && <Hint>{t('remoteAliases')}: {environment.aliases.join(' · ')}</Hint>}
      {environment.shared && <Hint>{t('remoteSharedHint')}</Hint>}
    </Section>}
    {!editing && !environment.shared && <ChecksPage t={t} view={{ revision, environments }} env={environment} call={call} errorText={failureText} />}
    {editor !== 'environment' && <Section title={t('remoteResources')} count={environment.hosts.length + resources.length + catalog.length}
      action={<div className="dt-actions">
        <Button size="sm" icon={<Icon name="plus" />} disabled={actions.disabled || editing}
          onClick={() => setEditor('new')}>{t('remoteAddHost')}</Button>
        <Button size="sm" disabled={actions.disabled || editing} onClick={() => setEditor('postgresql')}>{t('remoteAddPostgres')}</Button>
        <Button size="sm" disabled={actions.disabled || editing} onClick={() => setEditor('website-account')}>{t('remoteAddWebsite')}</Button>
        {catalogTypes.map(type => <Button key={type} size="sm" disabled={actions.disabled || editing}
          onClick={() => setEditor(type)}>{t(`remoteAddCatalog.${type}`)}</Button>)}
      </div>}>
      {transferRecord ? <RecordTransferEditor record={transferRecord} environment={environment} environments={environments}
        revision={revision} actions={actions} onCancel={() => setTransferId(undefined)} /> : editor === 'new' || editingHost
        ? <HostEditor key={editor} host={editingHost} environment={environment.id} revision={revision}
        actions={actions} onCancel={() => setEditor(undefined)} /> : resourceType
        ? <ResourceEditor key={editor} type={resourceType} resource={editingResource} environment={environment.id} revision={revision}
          actions={actions} onCancel={() => setEditor(undefined)} /> : catalogType ? <CatalogEditor key={editor} type={catalogType}
          resource={editingCatalog} environment={environment.id} revision={revision} actions={actions} projects={projects}
          onCancel={() => setEditor(undefined)} /> : <>
          {environment.hosts.map(host => <HostCard key={host.id} host={host} environment={environment.id} revision={revision}
            actions={actions} onEdit={() => setEditor(host.id)} onTransfer={openTransfer(host.id)} />)}
          {resources.map(resource => <ResourceCard key={resource.id} resource={resource} environment={environment} revision={revision}
            actions={actions} onEdit={() => setEditor(resource.id)} onTransfer={openTransfer(resource.id)} />)}
          {catalog.map(item => <CatalogCard item={item} key={item.id} environment={environment.id} revision={revision}
            projects={projects} actions={actions} onEdit={() => setEditor(item.id)} onTransfer={openTransfer(item.id)} />)}
          {!environment.hosts.length && !resources.length && !catalog.length && <Hint>{t('remoteNoResources')}</Hint>}
        </>}
    </Section>}
  </div>
}

export function RemotePage({ t }: { t: T }) {
  return <Language.Provider value={t}><Inventory /></Language.Provider>
}

function Inventory() {
  const t = useContext(Language)
  const [view, setView] = useState<ManagedView>()
  const [selected, setSelected] = useState<string>()
  const [creating, setCreating] = useState(false)
  const [transferring, setTransferring] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [error, setError] = useState<string>()
  const [epoch, setEpoch] = useState(0)
  const live = useRef(true), request = useRef(0), writing = useRef(false)
  const reload = useCallback(async () => {
    const id = ++request.current
    setLoading(true); setError(undefined)
    try {
      const next = await call('GET remote')
      if (live.current && request.current === id) {
        setView(next); setConflict(false); setCreating(false); setEpoch(value => value + 1)
        setSelected(current => next.environments.some(item => item.id === current) ? current : next.environments[0]?.id)
      }
    } catch (failure) { if (live.current && request.current === id) setError(failureText(t, failure)) }
    finally { if (live.current && request.current === id) setLoading(false) }
  }, [call, t])
  useEffect(() => { live.current = true; void reload(); return () => { live.current = false; request.current++ } }, [reload])
  const commit: Commit = async (write, select) => {
    if (writing.current || loading || conflict || !view) return false
    writing.current = true; setBusy(true); setError(undefined)
    const oldIds = select === 'new' ? new Set(view.environments.map(item => item.id)) : undefined
    try {
      const next = await write()
      if (!live.current) return false
      setView(current => current && current.revision > next.revision ? current : next)
      setCreating(false)
      setSelected(current => oldIds ? next.environments.find(item => !oldIds.has(item.id))?.id ?? current
        : select ?? (next.environments.some(item => item.id === current) ? current : next.environments[0]?.id))
      return true
    } catch (failure) {
      if (live.current) { setError(failureText(t, failure)); if (failure instanceof RemoteRequestError && failure.status === 409) setConflict(true) }
      return false
    } finally { writing.current = false; if (live.current) setBusy(false) }
  }
  const environment = view?.environments.find(item => item.id === selected)
  const actions: Actions = { commit, disabled: busy || loading || conflict, conflict: () => setConflict(true) }
  return <Section title={t('tab.remote')} action={<div className="dt-actions">
    <Button size="sm" disabled={!view || busy || loading} aria-expanded={transferring} onClick={() => setTransferring(value => !value)}>
      {t('remoteImport')} / {t('remoteExport')}</Button>
    <Button variant="outline" size="sm" icon={<Icon name="refresh" />} disabled={busy || loading}
      onClick={() => { void reload() }}>{t('remoteRefresh')}</Button></div>}>
    <Hint>{t('remoteIntro')}</Hint>
    {view && <ProductionAuthenticator key={`${epoch}:${view.revision}`} view={view} actions={actions} />}
    {error && <p className="dt-error" role="alert">{error}</p>}
    {conflict && <p className="dt-banner" role="status">{t('remoteConflict')}</p>}
    {loading && <p className="dt-hint" role="status">{t('loading')}</p>}
    {busy && <p className="dt-hint" role="status">{t('remotePending')}</p>}
    {view && transferring && <TransferConfiguration key={epoch} actions={actions} />}
    {view && <div className="dt-remote-layout">
      <nav className="dt-remote-nav" aria-label={t('remoteEnvironments')}>
        {[...view.environments].sort((a, b) => Number(!!b.shared) - Number(!!a.shared)).map(item => <button type="button" key={item.id} aria-label={item.name} disabled={busy || loading} className="dt-nav-item" aria-current={!creating
          && item.id === selected ? 'true' : undefined} onClick={() => { setCreating(false); setSelected(item.id); setEpoch(value => value + 1) }}>
          <span>{item.name}</span><span className="dt-count">{item.hosts.length + (item.resources?.length ?? 0) + (item.catalog?.length ?? 0)}</span>
        </button>)}
        <Button size="sm" icon={<Icon name="plus" />} disabled={actions.disabled} onClick={() => setCreating(true)}>
          {t('remoteAddEnvironment')}</Button>
      </nav>
      {creating ? <EnvironmentEditor key={`new:${view.revision}`} revision={view.revision} actions={actions} onCancel={() => setCreating(false)} />
        : environment ? <EnvironmentPanel key={`${environment.id}:${view.revision}:${epoch}`} environment={environment}
          revision={view.revision} environments={view.environments} actions={actions} /> : <Hint>{t('remoteNoEnvironments')}</Hint>}
    </div>}
  </Section>
}
