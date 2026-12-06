export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return true
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '')
  return (
    normalized === 'localhost'
    || normalized === '127.0.0.1'
    || normalized === '::1'
    || normalized.startsWith('127.')
  )
}

export function isLocalDeployment(ctx: { get?(service: string): unknown } | undefined): boolean {
  const webServer = ctx?.get?.('webServer') as { host?: string } | undefined
  if (!webServer) return true
  return isLoopbackHost(webServer.host)
}
