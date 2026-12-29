/** Host plugin registering the local TinyASR speech-to-text provider. */
import { isAbsolute } from 'node:path'
import { TinyAsrProvider } from './src/provider.js'
import { assertSupportedPlatform, releaseManifest } from './src/runtime.js'

export const name = 'speech-to-text-tinyasr'
export const inject = ['speechToText', 'subprocess']

const DEFAULTS = Object.freeze({
  providerId: 'tinyasr-local',
  defaultLanguage: 'ru',
  threads: 2,
  beam: 4,
  maxAudioBytes: 4 * 1024 * 1024,
  prepareTimeoutMs: 15 * 60 * 1000,
  inferenceTimeoutMs: 120 * 1000,
  idleTimeoutMs: 5 * 60 * 1000,
  maxPending: 4,
  graceMs: 1000,
  maxLogBytes: 64 * 1024,
  maxResponseBytes: 128 * 1024,
  progressIntervalMs: 100,
  selectOnActivate: true,
})

function positiveInteger(value, field, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw new Error(`TinyASR config field ${field} must be an integer from 1 to ${maximum}`)
  }
  return value
}

function normalizeConfig(raw) {
  const config = { ...DEFAULTS, ...(raw ?? {}) }
  if (typeof config.providerId !== 'string' || config.providerId.length === 0 || config.providerId === 'auto') {
    throw new Error('TinyASR providerId must be a non-empty id other than auto')
  }
  if (typeof config.dataRoot !== 'string' || !isAbsolute(config.dataRoot)) {
    throw new Error('TinyASR dataRoot must be an absolute directory')
  }
  if (typeof config.defaultLanguage !== 'string') {
    throw new Error('TinyASR defaultLanguage must be a string')
  }
  if (typeof config.selectOnActivate !== 'boolean') {
    throw new Error('TinyASR selectOnActivate must be boolean')
  }
  positiveInteger(config.threads, 'threads', 64)
  positiveInteger(config.beam, 'beam', 16)
  positiveInteger(config.maxAudioBytes, 'maxAudioBytes')
  positiveInteger(config.prepareTimeoutMs, 'prepareTimeoutMs')
  positiveInteger(config.inferenceTimeoutMs, 'inferenceTimeoutMs')
  positiveInteger(config.maxPending, 'maxPending')
  positiveInteger(config.graceMs, 'graceMs')
  positiveInteger(config.maxLogBytes, 'maxLogBytes')
  positiveInteger(config.maxResponseBytes, 'maxResponseBytes')
  positiveInteger(config.progressIntervalMs, 'progressIntervalMs')
  if (!Number.isInteger(config.idleTimeoutMs) || config.idleTimeoutMs < 0) {
    throw new Error('TinyASR idleTimeoutMs must be a non-negative integer')
  }
  return config
}

async function selectProvider(ctx, config) {
  try {
    if (ctx.get('settings') === undefined) return
    const current = ctx.speechToText.snapshot().selection
    if (current.mode === 'explicit' && current.providerId === config.providerId
      && current.language === config.defaultLanguage) return
    await ctx.speechToText.configure({
      providerId: config.providerId,
      language: config.defaultLanguage,
    })
  } catch (error) {
    ctx.logger.warn('TinyASR could not select itself as the default speech provider', error)
  }
}

/**
 * Register the provider beside the built-in cloud and SenseVoice providers.
 * The shared speech service, microphone UI, and API remain the built-in ones.
 * @param ctx - Host context with speechToText and a managed subprocess service.
 * @param rawConfig - validated deployment configuration from the bundle row.
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  assertSupportedPlatform()
  const manifest = releaseManifest()
  if (!manifest.models.languages.includes(config.defaultLanguage)) {
    throw new Error(`TinyASR defaultLanguage is not supported by this model set: ${config.defaultLanguage}`)
  }
  const provider = new TinyAsrProvider(ctx, config, manifest)
  const info = {
    id: config.providerId,
    name: 'TinyASR (en-ru-uk)',
    location: 'host-local',
    languages: manifest.models.languages,
    setupEstimate: {
      recommendedDiskBytes: 160 * 1024 * 1024,
      expectedMemoryBytes: 300 * 1024 * 1024,
      minimumMinutes: 1,
      maximumMinutes: 10,
    },
  }
  ctx.effect(() => {
    const unregister = ctx.speechToText.register({
      info,
      preparation: provider,
      transcribe: async (input, signal) => await provider.transcribe(input, signal),
    })
    provider.inspect()
    if (config.selectOnActivate) void selectProvider(ctx, config)
    return async () => {
      const removing = unregister()
      await provider.dispose()
      await removing
    }
  })
}
