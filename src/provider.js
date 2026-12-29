/** Host-owned TinyASR worker lifecycle and speech provider implementation. */
import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { inspectRuntime, prepareRuntime, releaseManifest } from './runtime.js'

const STEP_KINDS = ['check', 'model', 'vad', 'verify', 'load']
const RECORDABLE = new Set(['ready', 'standby', 'waking'])

function stepsAt(index, status = 'running') {
  return STEP_KINDS.map((kind, position) => {
    if (position < index) return { kind, status: 'complete' }
    if (position === index) {
      if (status === 'running') return { kind, status, startedAt: Date.now() }
      return { kind, status }
    }
    return { kind, status: 'pending' }
  })
}

function completedSteps() {
  return STEP_KINDS.map((kind) => ({ kind, status: 'complete' }))
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function abortReason(signal, fallback) {
  return signal.reason instanceof Error ? signal.reason : new Error(fallback)
}

function waitFor(promise, signal, fallback) {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => reject(abortReason(signal, fallback))
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

async function withTimeout(promise, timeoutMs, signal, message) {
  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = AbortSignal.any([signal, timeout])
  try {
    return await waitFor(promise, combined, message)
  } catch (error) {
    if (timeout.aborted && !signal.aborted) throw new Error(message)
    throw error
  }
}

function writeLine(stream, line) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      stream.off('error', onError)
      reject(error)
    }
    stream.once('error', onError)
    try {
      stream.write(line, (error) => {
        stream.off('error', onError)
        if (error) reject(error)
        else resolve()
      })
    } catch (error) {
      stream.off('error', onError)
      reject(error)
    }
  })
}

/** One replaceable local recognizer with preparation and a private child process. */
export class TinyAsrProvider {
  constructor(ctx, config, manifest = releaseManifest()) {
    this.ctx = ctx
    this.config = config
    this.manifest = manifest
    this.worker = undefined
    this.runtime = undefined
    this.tail = Promise.resolve()
    this.pendingJobs = 0
    this.idle = undefined
    this.currentStepIndex = 0
    this.lastProgressAt = 0
    this.listeners = new Set()
    this.lifetime = new AbortController()
    this.preparing = undefined
    this.disposing = false
    this.state = { phase: 'unprepared', steps: stepsAt(0, 'pending') }
  }

  snapshot() {
    return this.state
  }

  subscribe(listener) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  publish(state, steps) {
    if (this.preparing && ['ready', 'standby', 'unprepared', 'failed', 'cancelled'].includes(state.phase)) {
      this.preparing.completed = true
    }
    const previous = this.state
    this.state = { ...state, steps }
    const now = performance.now()
    if (state.phase === 'downloading' && previous.phase === 'downloading') {
      if (state.resource === previous.resource && state.completedBytes === previous.completedBytes
        && state.totalBytes === previous.totalBytes) return
      if (now - this.lastProgressAt < this.config.progressIntervalMs) return
    }
    this.lastProgressAt = now
    for (const listener of this.listeners) listener()
  }

  publishStandby() {
    this.publish({ phase: 'standby' }, stepsAt(4, 'pending'))
  }

  recordPreparation(state) {
    const index = STEP_KINDS.indexOf(state.step ?? 'check')
    if (index >= 0) this.currentStepIndex = index
    this.publish(state, stepsAt(Math.max(index, 0), 'running'))
  }

  runPreparation(run) {
    if (this.preparing || this.worker) return
    this.lifetime.signal.throwIfAborted()
    const abort = new AbortController()
    const task = { abort, settled: Promise.resolve(), completed: false }
    this.preparing = task
    task.settled = this.enqueue(run, abort.signal)
      .catch((error) => {
        if (this.lifetime.signal.aborted) return
        const cancelled = abort.signal.aborted
        const phase = cancelled ? 'cancelled' : 'failed'
        this.publish(
          phase === 'failed' ? { phase, message: messageOf(error) } : { phase },
          stepsAt(this.currentStepIndex, phase),
        )
      })
      .finally(() => { if (this.preparing === task) this.preparing = undefined })
  }

  /** Inspect cached assets without downloading, writing, or starting the worker. */
  inspect() {
    this.runPreparation(async (signal) => {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.config.prepareTimeoutMs)])
      this.currentStepIndex = 0
      this.publish({ phase: 'checking', step: 'check', startedAt: Date.now() }, stepsAt(0, 'running'))
      const paths = await inspectRuntime(this.config.dataRoot, deadline)
      deadline.throwIfAborted()
      if (paths !== undefined) {
        this.runtime = paths
        this.publish({ phase: 'standby' }, stepsAt(4, 'pending'))
      } else {
        this.publish({ phase: 'unprepared' }, stepsAt(0, 'complete'))
      }
    })
  }

  /** Start or join Host-owned model preparation. */
  prepare() {
    this.runPreparation(async (signal) => {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.config.prepareTimeoutMs)])
      this.currentStepIndex = 0
      this.publish({ phase: 'checking', step: 'check', startedAt: Date.now() }, stepsAt(0, 'running'))
      const paths = await prepareRuntime(this.config.dataRoot, deadline, (state) => this.recordPreparation(state))
      deadline.throwIfAborted()
      this.runtime = paths
      this.currentStepIndex = 4
      await this.start(deadline)
    })
  }

  /** Cancel unfinished preparation; completed readiness is retained. */
  async cancel() {
    const task = this.preparing
    if (!task) return
    if (!task.completed) task.abort.abort(new Error('TinyASR preparation cancelled'))
    await task.settled
  }

  /** Queue one complete recording for serialized recognition. */
  async transcribe(input, signal) {
    return await this.enqueue(async (combined) => {
      if (!RECORDABLE.has(this.state.phase)) {
        throw new Error(this.state.phase === 'unprepared'
          ? 'Prepare TinyASR before recording'
          : `TinyASR is not ready (${this.state.phase})`)
      }
      if (!(input.audio instanceof Uint8Array) || input.audio.byteLength === 0) {
        throw new Error('TinyASR received no audio')
      }
      if (input.audio.byteLength > this.config.maxAudioBytes) {
        throw new Error('Speech audio exceeds the configured TinyASR byte limit')
      }
      const language = this.resolveLanguage(input.language)
      let worker
      try {
        worker = await this.start(combined)
        const result = await this.request(worker, {
          command: 'transcribe',
          language,
          wav: Buffer.from(input.audio).toString('base64'),
          beam: this.config.beam,
        }, combined)
        return {
          text: result.text,
          audioSeconds: result.audioSeconds,
          inferenceSeconds: result.inferenceSeconds,
        }
      } catch (error) {
        if (error?.code !== 'invalid-input') await this.stop()
        throw error
      }
    }, signal)
  }

  /**
   * Execute one command of the streaming worker protocol through the same
   * serialized worker queue as final transcription.
   * @param command - stream_start, stream_push, stream_finish, or stream_cancel.
   * @param fields - command-specific protocol fields.
   * @returns the raw validated worker result containing an events array.
   */
  async liveRequest(command, fields = {}) {
    return await this.enqueue(async (combined) => {
      if (!RECORDABLE.has(this.state.phase)) {
        throw new Error(this.state.phase === 'unprepared'
          ? 'Prepare TinyASR before recording'
          : `TinyASR is not ready (${this.state.phase})`)
      }
      const worker = await this.start(combined)
      return await this.request(worker, { command, ...fields }, combined)
    }, this.lifetime.signal)
  }

  resolveLanguage(language) {
    const actual = language === 'auto' ? this.config.defaultLanguage : language
    if (!this.manifest.models.languages.includes(actual)) {
      throw new Error(`TinyASR model does not support language: ${language}`)
    }
    return actual
  }

  enqueue(run, signal) {
    const combined = AbortSignal.any([signal, this.lifetime.signal])
    combined.throwIfAborted()
    if (this.pendingJobs >= this.config.maxPending) {
      return Promise.reject(new Error('TinyASR transcription queue is full'))
    }
    clearTimeout(this.idle)
    this.pendingJobs += 1
    const job = this.tail.then(async () => {
      combined.throwIfAborted()
      return await run(combined)
    })
    this.tail = job.then(() => undefined, () => undefined).finally(() => {
      this.pendingJobs -= 1
      if (this.pendingJobs === 0 && !this.lifetime.signal.aborted && this.config.idleTimeoutMs > 0) {
        this.idle = setTimeout(() => {
          this.tail = this.tail.then(async () => { await this.stop() })
          void this.tail.catch((error) => { this.ctx.logger.warn('TinyASR worker idle cleanup failed', error) })
        }, this.config.idleTimeoutMs)
      }
    })
    return job
  }

  async start(signal) {
    if (this.worker !== undefined) return this.worker
    if (this.runtime === undefined) throw new Error('Prepare TinyASR before recording')
    const paths = this.runtime
    await mkdir(this.config.dataRoot, { recursive: true })
    this.currentStepIndex = 4
    this.publish({ phase: 'waking', step: 'load', startedAt: Date.now() }, stepsAt(4, 'running'))
    const argv = [paths.worker, '--model', paths.model, '--vad', paths.vad]
    if (paths.para !== undefined) argv.push('--para', paths.para)
    argv.push('--threads', String(this.config.threads))
    const handle = this.ctx.subprocess.spawn({
      argv,
      cwd: this.config.dataRoot,
      graceMs: this.config.graceMs,
      stdio: {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: { maxBytes: this.config.maxLogBytes },
      },
    })
    if (handle.stdin === undefined || handle.stdout === undefined) {
      handle.terminate()
      await handle.waitForExit().catch(() => {})
      throw new Error('TinyASR worker did not expose its protocol streams')
    }
    const worker = {
      handle,
      stdin: handle.stdin,
      lines: undefined,
      readyInfo: undefined,
      pending: new Map(),
      terminating: undefined,
      resolvingReady: undefined,
      rejectingReady: undefined,
      silent: false,
      exited: false,
      ready: undefined,
    }
    worker.ready = new Promise((resolve, reject) => {
      worker.resolvingReady = resolve
      worker.rejectingReady = reject
    })
    worker.lines = createInterface({ input: handle.stdout, crlfDelay: Infinity })
    worker.lines.on('line', (line) => this.handleLine(worker, line))
    void handle.done.then(
      (outcome) => this.handleExit(worker, undefined, outcome),
      (error) => this.handleExit(worker, error),
    )
    this.worker = worker
    try {
      await withTimeout(
        worker.ready,
        this.config.prepareTimeoutMs,
        signal,
        'Timed out while loading the TinyASR worker',
      )
      if (worker.exited) throw new Error('TinyASR worker exited during startup')
      this.publish({ phase: 'ready' }, completedSteps())
      return worker
    } catch (error) {
      if (this.worker === worker) this.worker = undefined
      await this.terminateWorker(worker, error)
      if (!this.preparing && !this.disposing) this.publishStandby()
      throw error
    }
  }

  handleLine(worker, line) {
    if (Buffer.byteLength(line) > this.config.maxResponseBytes) {
      void this.terminateWorker(worker, new Error('TinyASR worker response exceeded the byte limit'))
      return
    }
    let message
    try {
      message = JSON.parse(line)
    } catch {
      void this.terminateWorker(worker, new Error('TinyASR worker returned malformed JSON'))
      return
    }
    if (message?.type === 'ready') {
      if (worker.readyInfo !== undefined) {
        void this.terminateWorker(worker, new Error('TinyASR worker sent duplicate readiness'))
        return
      }
      if (message.protocol !== this.manifest.worker.protocol) {
        worker.rejectingReady(new Error(`Unsupported TinyASR worker protocol: ${message.protocol}`))
        return
      }
      worker.readyInfo = message
      worker.resolvingReady(message)
      return
    }
    if (message?.type === 'result') {
      const entry = typeof message.id === 'string' ? worker.pending.get(message.id) : undefined
      if (entry === undefined) return
      if (typeof message.text !== 'string' || !Number.isFinite(message.audioSeconds)
        || !Number.isFinite(message.inferenceSeconds) || message.audioSeconds < 0 || message.inferenceSeconds < 0) {
        worker.pending.delete(message.id)
        entry.reject(new Error('TinyASR worker returned an invalid transcript'))
        void this.terminateWorker(worker, new Error('TinyASR worker returned an invalid transcript'))
        return
      }
      worker.pending.delete(message.id)
      entry.resolve(message)
      return
    }
    if (message?.type === 'events') {
      const entry = typeof message.id === 'string' ? worker.pending.get(message.id) : undefined
      if (entry === undefined) return
      if (!Array.isArray(message.events)) {
        worker.pending.delete(message.id)
        entry.reject(new Error('TinyASR worker returned an invalid event list'))
        void this.terminateWorker(worker, new Error('TinyASR worker returned an invalid event list'))
        return
      }
      worker.pending.delete(message.id)
      entry.resolve(message)
      return
    }
    if (message?.type === 'error') {
      const entry = typeof message.id === 'string' ? worker.pending.get(message.id) : undefined
      if (entry === undefined) return
      const error = new Error(typeof message.message === 'string' ? message.message : 'TinyASR worker error')
      if (message.code === 'invalid-input') error.code = 'invalid-input'
      worker.pending.delete(message.id)
      entry.reject(error)
      return
    }
    void this.terminateWorker(worker, new Error('TinyASR worker sent an unknown protocol message'))
  }

  handleExit(worker, error, outcome) {
    worker.exited = true
    const diagnostic = worker.handle.collected.stderr?.readFrom(0).text?.trim()
    const reason = error instanceof Error
      ? error
      : new Error(`TinyASR worker exited${outcome?.exitCode !== undefined ? ` with code ${outcome.exitCode}` : ''}`
        + `${diagnostic ? `: ${diagnostic}` : ''}`)
    if (worker.readyInfo === undefined) worker.rejectingReady(reason)
    for (const entry of worker.pending.values()) entry.reject(reason)
    worker.pending.clear()
    worker.lines?.close()
    if (this.worker === worker) {
      this.worker = undefined
      if (worker.readyInfo !== undefined && !worker.silent && !this.disposing) this.publishStandby()
    }
  }

  async terminateWorker(worker, reason) {
    if (worker.terminating !== undefined) return await worker.terminating
    worker.terminating = (async () => {
      for (const entry of worker.pending.values()) entry.reject(reason)
      worker.pending.clear()
      if (worker.readyInfo === undefined) worker.rejectingReady(reason)
      worker.lines?.close()
      worker.handle.terminate()
      await worker.handle.waitForExit().catch(() => {})
      if (this.worker === worker) this.worker = undefined
    })()
    return await worker.terminating
  }

  async request(worker, payload, signal) {
    const id = randomUUID()
    const timeout = AbortSignal.timeout(this.config.inferenceTimeoutMs)
    const combined = AbortSignal.any([signal, timeout])
    const pending = new Promise((resolve, reject) => {
      worker.pending.set(id, { resolve, reject })
    })
    const abort = () => {
      const reason = signal.aborted
        ? abortReason(signal, 'TinyASR transcription cancelled')
        : new Error('TinyASR transcription timed out')
      const entry = worker.pending.get(id)
      if (entry !== undefined) {
        worker.pending.delete(id)
        entry.reject(reason)
      }
      void this.terminateWorker(worker, reason)
    }
    if (combined.aborted) abort()
    else combined.addEventListener('abort', abort, { once: true })
    try {
      if (!combined.aborted) await writeLine(worker.stdin, `${JSON.stringify({ id, ...payload })}\n`)
      return await pending
    } finally {
      combined.removeEventListener('abort', abort)
      worker.pending.delete(id)
    }
  }

  async stop() {
    const worker = this.worker
    if (worker === undefined) return
    worker.silent = true
    await this.terminateWorker(worker, new Error('TinyASR worker stopped'))
    if (!this.disposing) this.publishStandby()
  }

  /** Stop admission, cancel preparation, and join every owned process. */
  async dispose() {
    this.disposing = true
    this.listeners.clear()
    this.lifetime.abort(new Error('TinyASR provider disposed'))
    clearTimeout(this.idle)
    try {
      await this.tail
    } finally {
      if (this.worker !== undefined) await this.stop()
      await this.preparing?.settled
    }
  }
}
