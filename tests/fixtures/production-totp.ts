import { TOTP, URI } from 'otpauth'
import { vi } from 'vitest'
import type { ManagedStore } from '../../src/remote-ops/managed-store.ts'

/** Complete local enrollment one step before the approval, without sleeping or touching a real vault. */
export async function bindAuthenticator(store: ManagedStore) {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 30_000 })
  try {
    const { revision } = await store.view()
    const { uri, token } = await store.beginProductionTotp(revision)
    const app = URI.parse(uri)
    if (!(app instanceof TOTP)) throw new Error('Expected time-based enrollment')
    const view = await store.bindProductionTotp({ revision, token, code: app.generate() })
    return { app, revision: view.revision }
  } finally { vi.useRealTimers() }
}
