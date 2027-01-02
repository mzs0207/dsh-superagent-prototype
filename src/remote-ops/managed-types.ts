/** Shared public management contract. Browser code must import types only: never bundle vault/SSH code. */
import { z } from 'zod'
import { isIP } from 'node:net'
import { isWebsiteAddress, MAX_DATABASE_NAME_LENGTH, MAX_DATABASES, MAX_PRIVATE_KEY_LENGTH, WEBSITE_SYSTEMS } from './api.ts'
import { CATALOG_TYPES, type CatalogResource } from './catalog-types.ts'

const clean = (max: number) => z.string().trim().min(1).max(max).refine(value => !/[\u0000-\u001f\u007f-\u009f]/u.test(value), 'Control characters are not allowed')
export const RevisionSchema = z.number().int().nonnegative()
export const EnvironmentWriteSchema = z.object({ revision: RevisionSchema, name: clean(100),
  aliases: z.array(clean(100)).max(20).default([]), production: z.boolean().default(false) }).strict()
// Only creation defaults to non-production. A rename must not silently grant command access.
export const EnvironmentUpdateSchema = EnvironmentWriteSchema.extend({ production: z.boolean().optional() })
const AddressSchema = clean(253).refine(value => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value) || isIP(value) !== 0,
  'Use a hostname or IP address, not an SSH alias with options or a URL')
const PasswordSchema = z.string().max(4096).refine(value => !value.includes('\u0000'), 'NUL is not supported in passwords').optional()
const NotesSchema = z.string().trim().max(2000).refine(value => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)).default('')
const shared = { name: clean(100), notes: NotesSchema, allowWorker: z.boolean().default(false) }
const DatabaseName = clean(MAX_DATABASE_NAME_LENGTH)
const PostgresFields = z.object({ ...shared, type: z.literal('postgresql'), host: AddressSchema,
  port: z.number().int().min(1).max(65535).default(5432), database: DatabaseName, username: clean(100),
  additionalDatabases: z.array(DatabaseName).min(1).max(MAX_DATABASES - 1).optional(),
  tls: z.boolean().default(true), ca: z.string().trim().max(32768).default('') }).strict()
function uniqueDatabases({ database, additionalDatabases }: Pick<z.output<typeof PostgresFields>, 'database' | 'additionalDatabases'>) {
  return !additionalDatabases || (!additionalDatabases.includes(database) && new Set(additionalDatabases).size === additionalDatabases.length)
}
const duplicateDatabases = { path: ['additionalDatabases'], message: 'Database names must be unique' }
export const PostgresResourceSchema = PostgresFields.refine(uniqueDatabases, duplicateDatabases)
export type PostgresResource = z.output<typeof PostgresResourceSchema>
const WebsitePath = z.string().max(1024).refine(value => {
  const path = value.split('?', 1)[0]!
  // Canonical root-relative path only: no second authority, escaped separators or dot segments.
  return /^\/[A-Za-z0-9._~/-]*$/.test(path) && !path.includes('//')
    && !path.split('/').some(segment => segment === '.' || segment === '..')
    && !/[\s#\\\u0000-\u001f\u007f]/u.test(value)
}, 'Use a root-relative path with an optional query string')
const WebsiteOrigin = z.string().max(250).transform(value => value.replace(/([^/])\/$/, '$1'))
export const WebsiteResourceSchema = z.object({ ...shared, type: z.literal('website-account'),
  system: z.enum(WEBSITE_SYSTEMS).default('oms'),
  origin: WebsiteOrigin,
  username: clean(254), communityTermsAccepted: z.literal(true).optional(),
}).strict().superRefine((value, ctx) => {
  if (!isWebsiteAddress(value.origin, value.system)) ctx.addIssue({ code: 'custom', path: ['origin'], message: 'Invalid website address' })
  if (value.system !== 'zentao' && !z.email().safeParse(value.username).success) {
    ctx.addIssue({ code: 'custom', path: ['username'], message: 'An email address is required' })
  }
  if (value.communityTermsAccepted && value.system !== 'community') {
    ctx.addIssue({ code: 'custom', path: ['communityTermsAccepted'], message: 'Only community accounts support terms confirmation' })
  }
})
export const ResourceWriteSchema = z.discriminatedUnion('type', [
  PostgresFields.extend({ tls: z.boolean().optional(), revision: RevisionSchema, password: PasswordSchema })
    .refine(uniqueDatabases, duplicateDatabases),
  WebsiteResourceSchema.safeExtend({ revision: RevisionSchema, password: PasswordSchema }),
])
export const ResourceTypeSchema = z.enum(['linux-host', 'postgresql', 'website-account', ...CATALOG_TYPES])
export const TraceSchema = z.object({ environment: clean(100), resource: z.uuid(), query: clean(120).refine(value => value.length >= 2) }).strict()
export interface ProjectTrace {
  projects: { id: string; name: string; environment: string; commit?: string; files: string[]; truncated?: boolean; overview?: string }[]
  links: { source: string; target: string; description: string }[]
  truncated: boolean
}
export const ResourceSearchSchema = z.object({ environment: clean(100), type: ResourceTypeSchema.optional(),
  keyword: clean(100).optional(), resource: z.uuid().optional(), summary: z.enum(['overview', 'detail']).optional() }).strict()
  .refine(value => !value.summary || !!value.resource, 'A repository summary requires an exact project UUID. Look it up with type "project".')
export const ResourceActionSchema = z.object({ environment: clean(100), resource: z.uuid(),
  action: z.enum(['database', 'api', 'web']), database: DatabaseName.optional() }).strict()
export type ResourceCheck = z.input<typeof ResourceActionSchema>
export const ResourceExecSchema = z.object({
  environment: clean(100), host: z.uuid(),
  command: z.string().max(65_536).refine(value => value.trim().length > 0 && !value.includes('\0') && Buffer.byteLength(value) <= 65_536,
    'Provide a nonempty SSH command of up to 64 KiB without NUL characters.'),
}).strict()
export const ProductionSshSchema = ResourceExecSchema.extend({
  mode: z.enum(['plan', 'execute']), planId: z.string().regex(/^S[0-9a-f]{12}$/u).optional(),
  command: ResourceExecSchema.shape.command.refine(value => !/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}]/u.test(value),
    'Use a visible command without terminal or direction controls.'),
}).refine(value => (value.mode === 'execute') === (value.planId !== undefined), 'Only execution requires the confirmed plan ID.')
const databaseSqlFields = { environment: clean(100), host: z.uuid(), resource: z.uuid(), database: DatabaseName.optional(),
  sql: z.string().trim().min(1).max(65_536) }
const databaseMutationFields = { ...databaseSqlFields, expectedRows: z.number().int().min(0).max(1_000), verifySql: databaseSqlFields.sql.optional() }
export const DatabaseSqlSchema = z.discriminatedUnion('mode', [
  z.object({ ...databaseSqlFields, mode: z.literal('read') }).strict(),
  z.object({ ...databaseMutationFields, mode: z.enum(['preview', 'write']), planId: z.string().regex(/^P[0-9a-f]{12}$/u).optional() }).strict(),
])
export type DatabaseSqlRequest = z.infer<typeof DatabaseSqlSchema>
export type DatabaseSqlMutation = Exclude<DatabaseSqlRequest, { mode: 'read' }>
export const DatabaseSqlToolSchema = z.union([
  DatabaseSqlSchema, z.object({ ...databaseMutationFields, mode: z.literal('plan'), confirmAction: z.enum(['preview', 'write']).optional() }).strict(),
])
export type DatabaseSqlPlan = Extract<z.output<typeof DatabaseSqlToolSchema>, { mode: 'plan' }>
const WebsiteSessionSchema = z.object({ environment: clean(100), resource: z.uuid(), mode: z.enum(['api', 'web']) }).strict()
const TemporaryWebsiteLoginSchema = z.object({
  system: z.enum(WEBSITE_SYSTEMS), origin: WebsiteOrigin.optional(), username: clean(254), password: PasswordSchema.unwrap().min(1),
}).strict().refine(value => value.system === 'zentao' || z.email().safeParse(value.username).success,
  { path: ['username'], message: 'An email address is required' })
export const ResourceLoginSchema = z.union([WebsiteSessionSchema, WebsiteSessionSchema.omit({ resource: true }).extend({
  mode: z.literal('api'), temporary: TemporaryWebsiteLoginSchema,
})])
export type TemporaryWebsiteLogin = z.infer<typeof TemporaryWebsiteLoginSchema>
export const ResourceSessionReadSchema = WebsiteSessionSchema.extend({ path: WebsitePath })
export const ResourceSessionWriteSchema = WebsiteSessionSchema.omit({ mode: true }).extend({
  path: WebsitePath, method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']), body: z.string().max(65_536).optional(),
  idempotencyKey: z.uuid().optional(),
})
export type WebsiteWriteRequest = Omit<z.infer<typeof ResourceSessionWriteSchema>, 'environment' | 'resource'>
export const WebsiteWriteToolSchema = ResourceSessionWriteSchema.extend({
  mode: z.enum(['plan', 'execute']).optional(), planId: z.string().regex(/^W[0-9a-f]{12}$/u).optional(),
}).refine(value => (value.mode === 'execute') === (value.planId !== undefined), 'Only execution requires the confirmed website plan ID.')
export type WebsiteMode = z.infer<typeof WebsiteSessionSchema>['mode']
export const HostAuthSchema = z.enum(['password', 'private-key'])
export const PrivateKeySecretSchema = z.object({
  privateKey: z.string().min(1).max(MAX_PRIVATE_KEY_LENGTH), passphrase: PasswordSchema,
}).strict()
export type PrivateKeySecret = z.output<typeof PrivateKeySecretSchema>
export type SshSecret = { password: string; privateKey?: never; passphrase?: never } | (PrivateKeySecret & { password?: never })
export const HostWriteSchema = z.object({ revision: RevisionSchema, name: clean(100), host: AddressSchema,
  port: z.number().int().min(1).max(65535).default(22), username: clean(100).regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*\$?$/),
  auth: HostAuthSchema.optional(), password: PasswordSchema,
  privateKey: PrivateKeySecretSchema.shape.privateKey.optional(), passphrase: PasswordSchema, notes: NotesSchema }).strict()
export const DeleteSchema = z.object({ revision: RevisionSchema }).strict()
export const RecordTransferSchema = z.object({ revision: RevisionSchema, destination: z.uuid(), mode: z.enum(['copy', 'move']) }).strict()
export type RecordTransfer = z.input<typeof RecordTransferSchema>
export const FingerprintSchema = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/)
export const TrustSchema = z.object({ revision: RevisionSchema, token: z.string().uuid() }).strict()
export const ProbeSchema = z.object({ revision: RevisionSchema }).strict()
export type EnvironmentWrite = z.input<typeof EnvironmentWriteSchema>
export type HostWrite = z.input<typeof HostWriteSchema>
export type ResourceWrite = z.input<typeof ResourceWriteSchema>
export type ManagedResource = (z.output<typeof PostgresResourceSchema> | z.output<typeof WebsiteResourceSchema>) & { id: string; hasPassword: true }
export type ResourceAction = z.infer<typeof ResourceActionSchema>['action']
export interface ManagedHost {
  id: string
  type?: 'linux-host'
  notes?: string
  name: string
  host: string
  port: number
  username: string
  auth: z.infer<typeof HostAuthSchema>
  hasPassword: boolean
  hostKeyFingerprint: string | null
}
export interface ManagedEnvironment {
  id: string; name: string; aliases: string[]; production: boolean; shared?: true
  hosts: ManagedHost[]; resources?: ManagedResource[]; catalog?: CatalogResource[]
}
export interface ManagedView { revision: number; environments: ManagedEnvironment[]; productionTotpBound?: true }
export const TotpBindingSchema = TrustSchema.extend({ code: z.string().regex(/^[0-9]{6}$/u) })
export interface HostKeyProbe { fingerprint: string; token: string; expiresAt: string }
export interface ConnectionTest { ok: boolean; message: string; durationMs: number }
/** Internal-only connection material; no HTTP response or tool output may serialize this type. */
export type HostCredentials = { revision: number; host: ManagedHost } & SshSecret
/** Stable, non-sensitive management failures; never include request bodies or crypto/SSH internals. */
export class RemoteManagementError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 500, readonly code: string, message: string) { super(message) }
}
