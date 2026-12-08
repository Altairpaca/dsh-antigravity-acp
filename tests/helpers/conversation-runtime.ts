import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'

const require = createRequire(import.meta.url)

/** Load the real DSH browser assembler in Node; only its unused UI imports are stubbed. */
export function loadConversationRuntime(): typeof import('@deepseek-ai/dsh-client-ui-conversation/client') {
  let factory: ((resolve: (id: string) => unknown) => unknown) | undefined
  const generic: any = new Proxy(() => generic, { get: (_, key) => key === '__esModule' ? true : generic })
  const unusedUi = new Proxy({}, { get: () => generic })
  const deps: Record<string, unknown> = {
    '@deepseek-ai/cordis': { Service: class {} },
    '@deepseek-ai/dsh-client-store': {
      createSnapshotStore(initial: unknown) {
        let value = initial
        return { getSnapshot: () => value, set(next: unknown) { value = next }, subscribe: () => () => {} }
      },
      notifySubscribers(listeners: Set<() => void>) { for (const listener of listeners) listener() },
    },
    react: { __esModule: true, memo: (v: unknown) => v, forwardRef: (v: unknown) => v, createContext: () => ({}) },
  }
  const file = require.resolve('@deepseek-ai/dsh-client-ui-conversation/client')
  vm.runInNewContext(readFileSync(file, 'utf8'), {
    window: { __ModuleLoader__: { load(entry: { factory: typeof factory }) { factory = entry.factory } } },
  }, { filename: file })
  if (!factory) throw new Error('Did not load the shipped DSH Conversation bundle')
  return factory(id => deps[id] ?? unusedUi) as ReturnType<typeof loadConversationRuntime>
}
