/** Host-side streaming control exposed to the browser over the DSH Remote gateway. */
const SERVICE_KEY = 'tinyasrLive'
const NAMESPACE = 'tinyasrLive'
const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'
const MAX_PCM16_BASE64 = 4 * 1024 * 1024

const REMOTE_DESCRIPTOR = Object.freeze({
  version: 1,
  methods: Object.freeze([
    Object.freeze({ method: 'start', invocation: Object.freeze({ kind: 'direct' }) }),
    Object.freeze({ method: 'push', invocation: Object.freeze({ kind: 'direct' }) }),
    Object.freeze({ method: 'finish', invocation: Object.freeze({ kind: 'direct' }) }),
    Object.freeze({ method: 'cancel', invocation: Object.freeze({ kind: 'direct' }) }),
  ]),
})

/** One active live recording shared by the composer UI in this Host. */
export class TinyAsrLiveService {
  constructor(provider, preferredLanguage) {
    this.provider = provider
    this.preferredLanguage = preferredLanguage
    this.active = false
    this.starting = false
    Object.defineProperty(this, 'typertRemote', {
      value: Object.freeze({ service: this, serviceKey: SERVICE_KEY, namespace: NAMESPACE }),
      enumerable: true,
    })
  }

  /** Open one streaming session with the configured TinyASR language. */
  async start(language = '') {
    if (this.active || this.starting) throw new Error('A TinyASR live session is already active')
    this.starting = true
    try {
      let requested = typeof language === 'string' && language !== '' ? language : undefined
      if (requested === undefined) requested = this.preferredLanguage?.()
      if (typeof requested !== 'string' || requested === '') requested = this.provider.config.defaultLanguage
      let resolved
      try {
        resolved = this.provider.resolveLanguage(requested)
      } catch {
        resolved = this.provider.resolveLanguage(this.provider.config.defaultLanguage)
      }
      const response = await this.provider.liveRequest('stream_start', { language: resolved })
      this.active = true
      return { language: resolved, events: response.events }
    } catch (error) {
      try { await this.provider.liveRequest('stream_cancel') } catch {}
      throw error
    } finally {
      this.starting = false
    }
  }

  /** Push one base64 PCM16 chunk and return TinyASR streaming events. */
  async push(pcm16Base64) {
    if (!this.active) throw new Error('No active TinyASR live session')
    if (typeof pcm16Base64 !== 'string' || pcm16Base64.length === 0
      || pcm16Base64.length > MAX_PCM16_BASE64) {
      throw new Error('TinyASR live audio chunk is empty or too large')
    }
    const response = await this.provider.liveRequest('stream_push', { pcm16: pcm16Base64 })
    return { events: response.events }
  }

  /** Finish the recording and return the final commit/replace events. */
  async finish() {
    if (!this.active) throw new Error('No active TinyASR live session')
    try {
      const response = await this.provider.liveRequest('stream_finish')
      return { events: response.events }
    } finally {
      this.active = false
    }
  }

  /** Cancel capture and discard the worker session; safe when already idle. */
  async cancel() {
    if (!this.active) return { cancelled: false }
    try {
      await this.provider.liveRequest('stream_cancel')
      return { cancelled: true }
    } finally {
      this.active = false
    }
  }
}

Object.defineProperty(TinyAsrLiveService.prototype, REMOTE_METHOD_DESCRIPTOR, {
  configurable: true,
  value: REMOTE_DESCRIPTOR,
})
