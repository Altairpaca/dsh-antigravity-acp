import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import { RequestError } from '@agentclientprotocol/sdk'
import { parseSubagentRoute, resolveDiscoveryWorkspace, snapshotConfig } from './config.js'
import { isLocalDeployment } from './deployment.js'
import { AntigravityError } from './errors.js'
import { openSubagentBridge } from './subagent-bridge.js'
import { AcpProcess } from './acp-process.js'
import { NativeAcpSession } from './native-session.js'
import {
  buildPromptBlocks,
  hasActiveImages,
  isHumanMessage,
  MAX_SINGLE_IMAGE_BYTES,
  messageSignature,
  reasoningMetadata,
  utilityPrompt,
} from './model-utils.js'

export const PROVIDER = 'antigravity-native'

function failure(message, code) {
  return new LlmError(message, code)
}

function classify(error) {
  if (error instanceof LlmError) return error
  if (error instanceof AntigravityError) return failure(error.message, error.code)
  if (error instanceof RequestError) {
    if (error.code === -32000) {
      return failure('Sign in with the official agy outside DSH, then retry. This plugin never starts authentication.', 'ACP_AUTH_REQUIRED')
    }
    return failure(`Antigravity rejected the ACP request (${error.code}).`, 'ACP_RPC_ERROR')
  }
  return failure('Antigravity disconnected. Reopen the Session and check the agy history before retrying.', 'ACP_DISCONNECTED')
}

/** Native DSH model adapter backed by persistent, append-only agy sessions. */
export class AntigravityNativeAdapter extends LlmAdapter {
  constructor(config, ctx, store) {
    super()
    this.config = config
    this.ctx = ctx
    this.store = store
    this.sessions = new Map()
    this.retiring = new Set()
    this.catalog = undefined
    this.discovery = undefined
    this.configGeneration = 0
    this.disposed = false
  }

  providerInfo(provider) {
    return { id: provider, name: 'Antigravity ACP' }
  }

  invalidateDiscovery() {
    this.configGeneration += 1
    this.catalog = undefined
    this.discovery = undefined
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    if (sessions.length) {
      const closing = Promise.allSettled(sessions.map(session => session.close()))
      this.retiring.add(closing)
      void closing.then(() => { this.retiring.delete(closing) })
    }
  }

  assertGeneration(generation) {
    if (this.disposed) throw failure('Antigravity adapter has been disposed.', 'ACP_DISPOSED')
    if (generation !== this.configGeneration) {
      throw failure('Antigravity settings changed while preparing this request. Prepare it again before dispatch.', 'ACP_CONFIG_CHANGED')
    }
  }

  assertDeployment(config) {
    if (!config.allowNonLocalhost && !isLocalDeployment(this.ctx)) {
      throw failure('Antigravity is disabled on a non-localhost DSH listener. Enable Allow non-localhost deployments in Settings → Antigravity first.', 'ACP_NON_LOCALHOST_DISABLED')
    }
  }

  inputModalitiesFor(supportsImage) {
    return supportsImage && this.ctx.get('attachments') ? ['text', 'image'] : ['text']
  }

  imageRequestTarget(_provider, _model, image) {
    const maxBytes = Number.isSafeInteger(image?.bytes) && image.bytes > 0
      ? Math.min(image.bytes, MAX_SINGLE_IMAGE_BYTES)
      : MAX_SINGLE_IMAGE_BYTES
    return {
      width: image.width,
      height: image.height,
      maxBytes,
    }
  }

  async discover(config = snapshotConfig(this.config)) {
    this.assertDeployment(config)
    if (this.catalog) return this.catalog
    const generation = this.configGeneration
    this.discovery ??= (async () => {
      const session = await NativeAcpSession.start({
        runtime: this.ctx.subprocess,
        config,
        agent: undefined,
        approval: undefined,
        cwd: resolveDiscoveryWorkspace(config),
      })
      try {
        const modelOption = session.configOptions.find(option => option.id === 'model')
        const thinkingOption = session.configOptions.find(option => option.category === 'thought_level')
        const reasoning = reasoningMetadata(thinkingOption)
        const supportsImage = session.promptCapabilities?.image === true
        const models = (modelOption?.options ?? []).flatMap(entry =>
          'value' in entry ? [entry] : (entry.options ?? []),
        ).map(model => ({
          id: model.value,
          name: model.name || model.value,
          description: 'Antigravity ACP with agy-native history and tools',
          reasoning,
        }))
        return { models, reasoning, supportsImage }
      } finally {
        await session.close()
      }
    })()
    const discovery = this.discovery
    try {
      const catalog = await discovery
      if (generation === this.configGeneration && this.discovery === discovery) this.catalog = catalog
      return catalog
    } catch (error) {
      if (this.discovery === discovery) this.discovery = undefined
      throw classify(error)
    }
  }

  async listModels(provider) {
    const { models, supportsImage } = await this.discover()
    const inputModalities = this.inputModalitiesFor(supportsImage)
    return models.map(model => ({ ...model, provider, inputModalities }))
  }

  async resolveModel(provider, model) {
    const config = snapshotConfig(this.config)
    const { models, reasoning, supportsImage } = await this.discover(config)
    const selected = models.find(candidate => candidate.id === model)
    return {
      provider,
      id: model,
      name: selected?.name ?? model,
      inputModalities: this.inputModalitiesFor(supportsImage),
      context: { contextWindow: config.contextWindow },
      reasoning,
    }
  }

  async prepareCall(provider, model, signal) {
    const generation = this.configGeneration
    const config = snapshotConfig(this.config)
    const resolved = await this.resolveModel(provider, model, signal)
    this.assertGeneration(generation)
    return {
      model: resolved,
      stream: options => this.streamWithConfig(options, config, generation),
    }
  }

  async *utility(options, config, generation) {
    this.assertGeneration(generation)
    if (options.purpose === 'session-title' && !config.generateTitle) {
      throw failure('Antigravity title generation is disabled. DSH will keep its fallback title.', 'ACP_TITLE_DISABLED')
    }
    const session = await NativeAcpSession.start({
      runtime: this.ctx.subprocess,
      config,
      agent: undefined,
      approval: undefined,
      cwd: resolveDiscoveryWorkspace(config),
    })
    try {
      this.assertGeneration(generation)
      await session.applySelection(options.model, options.reasoningEffort)
      this.assertGeneration(generation)
      const prompt = utilityPrompt(options)
      if (Buffer.byteLength(prompt, 'utf8') > config.maxPromptBytes) {
        throw failure('The Antigravity utility request is too large. Shorten the conversation or utility input.', 'ACP_PROMPT_TOO_LARGE')
      }
      yield* session.prompt(prompt, options.signal)
    } finally {
      await session.close()
    }
  }

  stream(options) {
    return this.streamWithConfig(options, snapshotConfig(this.config), this.configGeneration)
  }

  async *streamWithConfig(options, config, generation) {
    this.assertGeneration(generation)
    this.assertDeployment(config)
    if (options.purpose === 'compaction') {
      throw failure('DSH compaction is not supported for an Antigravity-bound Session. Start a new Session instead.', 'ACP_UNSUPPORTED_PURPOSE')
    }
    if (options.purpose !== undefined || options.sessionId === undefined) {
      yield* this.utility(options, config, generation)
      return
    }
    const sessionId = options.sessionId
    const agent = this.ctx.agents.get(sessionId)
    if (!agent) throw failure('The DSH Session is not active. Reopen it before using Antigravity.', 'ACP_SESSION_UNAVAILABLE')
    const cwd = this.ctx.workingDirectory.get(agent.session)
    const userMessages = options.messages.filter(isHumanMessage)
    let binding = await this.store.get(sessionId)
    this.assertGeneration(generation)
    let session = this.sessions.get(sessionId)
    if (!binding && userMessages.length !== 1) {
      throw failure('An existing DSH Session cannot switch to Antigravity. Start a new Session instead.', 'ACP_MODEL_FAMILY_LOCKED')
    }
    if (binding && binding.cwd !== cwd) {
      throw failure('The workspace of an Antigravity-bound Session cannot change. Start a new Session in the other directory.', 'ACP_WORKSPACE_CHANGED')
    }
    const previousCount = binding?.forwardedUserCount ?? 0
    if (userMessages.length < previousCount) {
      throw failure('Editing, forking, regeneration and compaction are disabled for Antigravity-bound Sessions.', 'ACP_HISTORY_DIVERGED')
    }
    if (previousCount > 0 && messageSignature(userMessages[previousCount - 1]) !== binding.lastUserSignature) {
      throw failure('The DSH history no longer matches the agy history. Start a new Antigravity Session instead.', 'ACP_HISTORY_DIVERGED')
    }
    if (userMessages.length === previousCount) {
      const source = options.messages.filter(message => message.role === 'user').at(-1)?.source
      if (source?.kind === 'subagent-settled' && session?.bridge?.ownsChild(source.senderSessionId)) {
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      throw failure('This message was already sent to Antigravity. Retry is disabled to prevent duplicate tool execution.', 'ACP_DUPLICATE_PROMPT')
    }
    if (!session?.process || session.disconnected) {
      await session?.close()
      const route = parseSubagentRoute(config.subagentRoute)
      let bridge
      if (route) {
        try {
          if (!isLocalDeployment(this.ctx)) throw new Error('Native DSH delegation requires a loopback-only DSH listener.')
          bridge = await openSubagentBridge({ ctx: this.ctx, agent, route })
        } catch (error) {
          throw failure(`Native DSH delegation is unavailable: ${error.message}`, 'ACP_SUBAGENTS_UNAVAILABLE')
        }
      }
      try {
        session = await NativeAcpSession.start({
          runtime: this.ctx.subprocess,
          config,
          agent,
          approval: this.ctx.get('approval'),
          cwd,
          sessionId: binding?.agySessionId,
          bridge,
        })
        this.assertGeneration(generation)
      } catch (error) {
        await session?.close()
        throw classify(error)
      }
      this.sessions.set(sessionId, session)
    }
    const pendingMessages = userMessages.slice(previousCount)
    if (hasActiveImages(pendingMessages) && !session.promptCapabilities?.image) {
      throw failure('This Antigravity CLI version does not support image attachments.', 'ACP_IMAGE_UNSUPPORTED')
    }
    let promptBlocks
    try {
      promptBlocks = await buildPromptBlocks(pendingMessages, {
        attachments: this.ctx.get('attachments'),
        imageTarget: ref => this.imageRequestTarget(options.provider, options.model, ref),
        signal: options.signal,
      })
    } catch (error) {
      if (error instanceof LlmError) throw error
      if (options.signal?.aborted) throw failure('Antigravity generation was cancelled.', 'ABORTED')
      throw failure('Could not read an attached image from DSH storage.', 'ACP_ATTACHMENT_READ_FAILED')
    }
    this.assertGeneration(generation)
    if (!promptBlocks.length) throw failure('Enter a text message or attach an image before using Antigravity.', 'ACP_EMPTY_PROMPT')
    try {
      await session.applySelection(options.model, options.reasoningEffort)
      this.assertGeneration(generation)
      binding = {
        agySessionId: session.sessionId,
        cwd,
        forwardedUserCount: userMessages.length,
        lastUserSignature: messageSignature(userMessages.at(-1)),
      }
      await this.store.put(sessionId, binding)
      this.assertGeneration(generation)
      yield* session.prompt(promptBlocks, options.signal)
    } catch (error) {
      throw classify(error)
    }
  }

  async dispose() {
    this.disposed = true
    this.configGeneration += 1
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    await Promise.allSettled([
      ...sessions.map(session => session.close()),
      ...this.retiring,
    ])
    this.retiring.clear()
    await this.store.close()
  }
}
