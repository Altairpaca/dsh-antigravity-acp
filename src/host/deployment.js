import { isLoopbackHost } from '@deepseek-ai/dsh-host-webserver'

/** Whether the Host has no Web listener or binds only a local loopback interface. */
export function isLocalDeployment(ctx) {
  const webServer = ctx.get('webServer')
  return webServer === undefined || isLoopbackHost(webServer.host)
}
