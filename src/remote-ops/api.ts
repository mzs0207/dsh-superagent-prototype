import type { ManagedView, EnvironmentWrite, HostWrite, HostKeyProbe, ConnectionTest, PrivateKeySecret, RecordTransfer, ResourceCheck, ResourceWrite } from './managed-types.ts'
import type { CatalogWrite } from './catalog-types.ts'
import type { ProjectTrace } from './managed-types.ts'
import type { ProjectSummaryView } from './project-refresh.ts'
import type { ImportPreview, PortableBundle } from './portable.ts'
import type { Inspection, SavedCheck, Report, Difference } from './inspections.ts'

export const REMOTE_PAGE = '/environment-resources'
export const REMOTE_API = `${REMOTE_PAGE}/api/`
export const MAX_PRIVATE_KEY_LENGTH = 16_384
export const MAX_DATABASES = 50
export const MAX_DATABASE_NAME_LENGTH = 100

export const WEBSITE_SYSTEMS = ['oms', 'community', 'zentao'] as const
export type WebsiteSystem = typeof WEBSITE_SYSTEMS[number]

type ResourceLogin = { username: string } & (
  { type: 'postgresql'; host: string; port: number; ca?: string }
  | { type: 'website-account'; origin: string; system?: WebsiteSystem }
)

/** Only a change to the saved login target requires re-entering the credential. */
export function resourceLoginChanged(saved: ResourceLogin, next: ResourceLogin): boolean {
  if (saved.username !== next.username.trim()) return true
  if (saved.type === 'postgresql' && next.type === 'postgresql') {
    return saved.host !== next.host.trim() || saved.port !== next.port || (saved.ca ?? '') !== (next.ca?.trim() ?? '')
  }
  if (saved.type === 'website-account' && next.type === 'website-account') {
    return saved.origin !== next.origin.replace(/\/$/u, '') || (saved.system ?? 'oms') !== (next.system ?? 'oms')
  }
  return true
}

/** HTTPS or literal private IPv4 HTTP. ZenTao can additionally live under an installation path. */
export function isWebsiteAddress(value: string, system: WebsiteSystem): boolean {
  try {
    const url = new URL(value)
    const path = url.pathname === '/' ? '' : url.pathname.replace(/\/$/, '')
    if (path && (system !== 'zentao' || !/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(path))) return false
    const base = url.origin + path
    if (value !== base && value !== `${base}/`) return false
    // URL canonicalizes IPv4 before the origin comparison above.
    return url.protocol === 'https:' || (url.protocol === 'http:'
      && /^(?:10\.\d+|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d+\.\d+$/.test(url.hostname))
  } catch { return false }
}

type ModelOption = { id: string; name: string }

export interface RemoteApi {
  'GET remote': { response: ManagedView }
  'GET remote/checks': { response: { items: SavedCheck[]; recent: Inspection[] } }
  'POST remote/checks': { body: { name: string; revision: number; plan: Inspection }; response: SavedCheck }
  'POST remote/checks/run': { body: { revision: number; plan: Inspection; against?: Inspection }
    response: { left: Report; right?: Report; comparison?: Difference[] } }
  'POST remote/checks/:id/run': { response: Report }
  'DELETE remote/checks/:id': { response: SavedCheck[] }
  'PUT remote/checks/:id/schedule': { body: { frequency: string; feishu: boolean } | null; response: SavedCheck[] }
  'POST remote/authenticator/start': { body: { revision: number }; response: { token: string; uri: string; expires: number } }
  'POST remote/authenticator/confirm': { body: { revision: number; token: string; code: string }; response: ManagedView }
  'GET remote/models': { response: (ModelOption & { models: ModelOption[] })[] }
  'POST remote/environments': { body: EnvironmentWrite; response: ManagedView }
  'PUT remote/environments/:environment': { body: EnvironmentWrite; response: ManagedView }
  'DELETE remote/environments/:environment': { body: { revision: number }; response: ManagedView }
  'POST remote/environments/:environment/hosts': { body: HostWrite; response: ManagedView }
  'PUT remote/environments/:environment/hosts/:host': { body: HostWrite; response: ManagedView }
  'DELETE remote/environments/:environment/hosts/:host': { body: { revision: number }; response: ManagedView }
  'POST remote/environments/:environment/hosts/:host/probe': { body: { revision: number }; response: HostKeyProbe }
  'POST remote/environments/:environment/hosts/:host/trust': { body: { revision: number; token: string }; response: ManagedView }
  'POST remote/environments/:environment/hosts/:host/test': { body: { revision: number }; response: ConnectionTest }
  'POST remote/environments/:environment/resources': { body: ResourceWrite; response: ManagedView }
  'PUT remote/environments/:environment/resources/:resource': { body: ResourceWrite; response: ManagedView }
  'DELETE remote/environments/:environment/resources/:resource': { body: { revision: number }; response: ManagedView }
  'POST remote/environments/:environment/resources/:resource/check': {
    body: Omit<ResourceCheck, 'environment' | 'resource'> & { revision: number }; response: ConnectionTest
  }
  'POST remote/environments/:environment/catalog': { body: CatalogWrite; response: ManagedView }
  'PUT remote/environments/:environment/catalog/:resource': { body: CatalogWrite; response: ManagedView }
  'DELETE remote/environments/:environment/catalog/:resource': { body: { revision: number }; response: ManagedView }
  'POST remote/environments/:environment/records/:resource/transfer': { body: RecordTransfer; response: ManagedView }
  'POST remote/environments/:environment/projects/:resource/trace': { body: { query: string }; response: ProjectTrace }
  'GET remote/environments/:environment/projects/:resource/summary': { response: ProjectSummaryView }
  'POST remote/environments/:environment/projects/:resource/summary': { response: ProjectSummaryView }
  'GET remote/export': { response: PortableBundle }
  'POST remote/import/preview': { body: { bundle: unknown }; response: ImportPreview }
  'POST remote/import': { body: { bundle: unknown; revision: number; passwords: Record<string, string>;
    privateKeys?: Record<string, PrivateKeySecret> }; response: ManagedView }
}

type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
export type RemoteParams<K extends keyof RemoteApi> = Params<Path<K>>
export type RemoteRequest<K extends keyof RemoteApi> = RemoteParams<K> & Omit<RemoteApi[K], 'response'>
