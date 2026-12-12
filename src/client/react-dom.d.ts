/**
 * Minimal ambient declaration for the one react-dom API the client bundle uses.
 *
 * `react-dom` is a declared client bundle external (tsdown.config.ts) so the
 * host provides it at runtime, but the package ships no types and this repo
 * deliberately keeps no `@types/react-dom` dependency just for `createPortal`.
 */
declare module 'react-dom' {
  import type { ReactNode, ReactPortal } from 'react'
  export function createPortal(children: ReactNode, container: Element | DocumentFragment, key?: string | null): ReactPortal
}
