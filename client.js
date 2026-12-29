/**
 * Composer half of the TinyASR bundle: a live microphone button that streams
 * 16 kHz PCM to the Host worker and writes partial Russian/English/Ukrainian
 * text into the draft as TinyASR emits events. The shipped microphone remains
 * available for ordinary final-only dictation.
 */
window.__ModuleLoader__.load({
  id: 'dsh-speech-to-text-tinyasr',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const NS = 'tinyasrLive'
    const MAX_RECORDING_MS = 120_000
    const WORKLET_NAME = 'tinyasr-dsh-capture'
    const WORKLET_SOURCE = [
      'class TinyAsrCaptureProcessor extends AudioWorkletProcessor {',
      '  constructor() {',
      '    super();',
      '    this.buf = new Float32Array(2560);',
      '    this.len = 0;',
      '    this.port.onmessage = (event) => {',
      '      if (event.data === "flush") {',
      '        if (this.len > 0) this.port.postMessage(this.buf.slice(0, this.len));',
      '        this.len = 0;',
      '        this.port.postMessage({ flushed: true });',
      '      }',
      '    };',
      '  }',
      '  process(inputs) {',
      '    const channel = inputs[0] && inputs[0][0];',
      '    if (!channel) return true;',
      '    for (let i = 0; i < channel.length; i += 1) {',
      '      this.buf[this.len] = channel[i];',
      '      this.len += 1;',
      '      if (this.len === this.buf.length) {',
      '        this.port.postMessage(this.buf);',
      '        this.buf = new Float32Array(2560);',
      '        this.len = 0;',
      '      }',
      '    }',
      '    return true;',
      '  }',
      '}',
      `registerProcessor("${WORKLET_NAME}", TinyAsrCaptureProcessor);`,
    ].join('\n')

    const DICTIONARIES = {
      en: {
        start: 'Start live TinyASR voice input',
        stop: 'Stop and keep transcript',
        cancel: 'Cancel live voice input',
        requesting: 'Preparing microphone…',
        listening: 'Listening…',
        finishing: 'Finishing…',
        notReady: 'TinyASR is not ready. Prepare the model in the Voice input bundle details.',
        draftChanged: 'The draft changed while recording, so live input stopped.',
        failed: 'Live voice input failed: {message}',
        'capture.permission': 'Microphone access was denied.',
        'capture.device': 'No microphone was found.',
        'capture.busy': 'The microphone is busy in another application.',
        'capture.unavailable': 'Live microphone capture is unavailable in this window.',
      },
      ru: {
        start: 'Включить живой голосовой ввод TinyASR',
        stop: 'Остановить и оставить текст',
        cancel: 'Отменить живой голосовой ввод',
        requesting: 'Готовлю микрофон…',
        listening: 'Слушаю…',
        finishing: 'Завершаю…',
        notReady: 'TinyASR не готов. Подготовьте модель в настройках голосового ввода.',
        draftChanged: 'Черновик изменился во время записи — живой ввод остановлен.',
        failed: 'Ошибка живого ввода: {message}',
        'capture.permission': 'Нет доступа к микрофону.',
        'capture.device': 'Микрофон не найден.',
        'capture.busy': 'Микрофон занят другим приложением.',
        'capture.unavailable': 'Захват микрофона в этом окне недоступен.',
      },
    }

    function wordsToText(words) {
      let text = ''
      for (const word of words) {
        if (!word || typeof word.text !== 'string' || word.text === '') continue
        if (text !== '' && word.join !== true) text += ' '
        text += word.text
      }
      return text
    }

    /** TinyASR streaming events folded into committed and open words. */
    class TranscriptState {
      constructor() {
        this.committed = []
        this.partial = []
        this.text = ''
      }

      apply(events) {
        if (!Array.isArray(events)) return false
        for (const event of events) {
          if (!event || typeof event.type !== 'string') continue
          if (event.type === 'commit' && Array.isArray(event.words)) {
            this.committed = this.committed.concat(event.words)
            this.partial = []
          } else if (event.type === 'replace' && Array.isArray(event.words)) {
            this.committed = event.words.slice()
            this.partial = []
          } else if (event.type === 'partial') {
            this.partial = [
              ...(Array.isArray(event.open) ? event.open : []),
              ...(Array.isArray(event.tail) ? event.tail : []),
            ]
          }
        }
        const next = wordsToText(this.committed.concat(this.partial))
        if (next === this.text) return false
        this.text = next
        return true
      }

      finish() {
        this.partial = []
        this.text = wordsToText(this.committed)
      }
    }

    class CaptureError extends Error {
      constructor(code, message) {
        super(message || code)
        this.name = 'CaptureError'
        this.code = code
      }
    }

    class PcmCapture {
      constructor() {
        this.context = undefined
        this.stream = undefined
        this.source = undefined
        this.node = undefined
        this.mute = undefined
        this.url = undefined
        this.onChunk = undefined
        this.flushResolve = undefined
        this.cancelled = false
        this.stopping = undefined
      }

      async start(onChunk) {
        this.onChunk = onChunk
        const devices = navigator.mediaDevices
        if (!devices || typeof devices.getUserMedia !== 'function') {
          throw new CaptureError('unavailable')
        }
        let stream
        try {
          stream = await devices.getUserMedia({
            audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
            video: false,
          })
        } catch (error) {
          if (error && (error.name === 'NotAllowedError' || error.name === 'PermissionDeniedError')) {
            throw new CaptureError('permission')
          }
          if (error && (error.name === 'NotFoundError' || error.name === 'OverconstrainedError'
            || error.name === 'DevicesNotFoundError')) {
            throw new CaptureError('device')
          }
          if (error && (error.name === 'NotReadableError' || error.name === 'TrackStartError')) {
            throw new CaptureError('busy')
          }
          throw new CaptureError('unavailable', error instanceof Error ? error.message : undefined)
        }
        if (this.cancelled) {
          stream.getTracks().forEach((track) => track.stop())
          throw new CaptureError('unavailable')
        }
        this.stream = stream
        try {
          const AudioContextClass = window.AudioContext || window.webkitAudioContext
          if (!AudioContextClass || typeof window.AudioWorkletNode !== 'function') {
            throw new Error('AudioWorklet is unavailable')
          }
          this.context = new AudioContextClass({ sampleRate: 16000, latencyHint: 'interactive' })
          this.url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }))
          await this.context.audioWorklet.addModule(this.url)
          this.source = this.context.createMediaStreamSource(stream)
          this.node = new window.AudioWorkletNode(this.context, WORKLET_NAME, {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            channelCount: 1,
            channelCountMode: 'explicit',
          })
          this.node.port.onmessage = (event) => {
            const data = event.data
            if (data instanceof Float32Array) {
              if (this.onChunk) this.onChunk(data)
            } else if (data && data.flushed === true) {
              const resolve = this.flushResolve
              this.flushResolve = undefined
              if (resolve) resolve()
            }
          }
          this.mute = this.context.createGain()
          this.mute.gain.value = 0
          this.source.connect(this.node)
          this.node.connect(this.mute)
          this.mute.connect(this.context.destination)
          if (this.context.state === 'suspended') await this.context.resume()
        } catch (error) {
          await this.stop()
          throw new CaptureError('unavailable', error instanceof Error ? error.message : undefined)
        }
      }

      stop() {
        if (this.stopping) return this.stopping
        this.cancelled = true
        this.stopping = (async () => {
          if (this.node && this.context) {
            await new Promise((resolve) => {
              const timer = setTimeout(() => {
                this.flushResolve = undefined
                resolve()
              }, 150)
              this.flushResolve = () => {
                clearTimeout(timer)
                resolve()
              }
              try { this.node.port.postMessage('flush') } catch { clearTimeout(timer); resolve() }
            })
          }
          try { this.source?.disconnect() } catch {}
          try { this.node?.disconnect() } catch {}
          try { this.node?.port?.close?.() } catch {}
          try { this.mute?.disconnect() } catch {}
          this.onChunk = undefined
          if (this.stream) {
            this.stream.getTracks().forEach((track) => track.stop())
            this.stream = undefined
          }
          const context = this.context
          this.context = undefined
          if (context) { try { await context.close() } catch {} }
          if (this.url) {
            URL.revokeObjectURL(this.url)
            this.url = undefined
          }
        })()
        return this.stopping
      }
    }

    function encodePcm16Base64(chunks) {
      let total = 0
      for (const chunk of chunks) total += chunk.length
      const bytes = new Uint8Array(total * 2)
      const view = new DataView(bytes.buffer)
      let offset = 0
      for (const chunk of chunks) {
        for (let i = 0; i < chunk.length; i += 1) {
          const value = Math.max(-1, Math.min(1, chunk[i]))
          view.setInt16(offset, Math.round(value * (value < 0 ? 32768 : 32767)), true)
          offset += 2
        }
      }
      let binary = ''
      for (let i = 0; i < bytes.length; i += 8192) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
      }
      return btoa(binary)
    }

    class LiveSession {
      constructor({ startLive, pushLive, finishLive, cancelLive, onText, onError }) {
        this.startLive = startLive
        this.pushLive = pushLive
        this.finishLive = finishLive
        this.cancelLive = cancelLive
        this.onText = onText
        this.onError = onError
        this.transcript = new TranscriptState()
        this.queue = []
        this.processing = undefined
        this.accepting = true
        this.paused = true
        this.closed = false
        this.started = false
        this.failed = undefined
        this.abort = new AbortController()
      }

      async start() {
        const info = await this.startLive('', this.abort.signal)
        this.started = true
        return info
      }

      resume() {
        this.paused = false
        this.kick()
      }

      enqueue(chunk) {
        if (!this.accepting || this.closed) return
        this.queue.push(chunk)
        if (!this.paused) this.kick()
      }

      kick() {
        if (this.paused || this.processing || this.closed || this.queue.length === 0) return
        const task = this.drain()
          .catch((error) => { this.fail(error) })
          .finally(() => {
            if (this.processing === task) this.processing = undefined
            if (!this.closed && this.queue.length > 0) this.kick()
          })
        this.processing = task
      }

      async drain() {
        while (this.queue.length > 0 && !this.closed) {
          const chunks = this.queue
          this.queue = []
          const result = await this.pushLive(encodePcm16Base64(chunks), this.abort.signal)
          if (this.closed) return
          if (!result || !Array.isArray(result.events)) {
            throw new Error('TinyASR streaming returned no events')
          }
          if (this.transcript.apply(result.events) && this.onText) this.onText(this.transcript.text)
        }
      }

      fail(error) {
        if (this.closed) return
        this.failed = error
        this.closed = true
        this.accepting = false
        this.abort.abort()
        this.queue = []
        if (this.onError) this.onError(error)
      }

      async waitIdle() {
        for (;;) {
          if (this.processing) {
            await this.processing
            continue
          }
          if (!this.closed && this.queue.length > 0) {
            this.kick()
            if (this.processing) continue
          }
          return
        }
      }

      async finish() {
        this.accepting = false
        await this.waitIdle()
        if (this.failed) throw this.failed
        if (this.closed) throw new Error('TinyASR live session is closed')
        try {
          const result = await this.finishLive(this.abort.signal)
          if (!result || !Array.isArray(result.events)) {
            throw new Error('TinyASR finish returned no events')
          }
          this.transcript.apply(result.events)
          this.transcript.finish()
          return this.transcript.text
        } finally {
          this.started = false
          this.closed = true
        }
      }

      async cancel() {
        this.accepting = false
        this.closed = true
        this.queue = []
        this.abort.abort()
        if (this.processing) {
          try { await this.processing } catch {}
        }
        if (this.started) {
          this.started = false
          try { await this.cancelLive(new AbortController().signal) } catch {}
        }
      }
    }

    function LiveIcon() {
      return h('svg', {
        viewBox: '0 0 20 20', width: 16, height: 16, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
      },
        h('rect', { x: 7.2, y: 2.5, width: 5.6, height: 9, rx: 2.8 }),
        h('path', { d: 'M4.8 9.3v1a5.2 5.2 0 0 0 10.4 0v-1' }),
        h('path', { d: 'M10 15.5v2' }),
        h('path', { d: 'M7 17.5h6' }),
        h('circle', { cx: 15.8, cy: 4.2, r: 1.7, fill: 'var(--dsw-alias-state-error-primary)', stroke: 'none' }),
      )
    }

    function StopIcon() {
      return h('svg', { viewBox: '0 0 20 20', width: 14, height: 14, 'aria-hidden': true },
        h('rect', { x: 4.5, y: 4.5, width: 11, height: 11, rx: 2.2, fill: 'currentColor' }),
      )
    }

    function CloseIcon() {
      return h('svg', {
        viewBox: '0 0 20 20', width: 14, height: 14, fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.8, strokeLinecap: 'round', 'aria-hidden': true,
      },
        h('path', { d: 'M5 5l10 10M15 5L5 15' }),
      )
    }

    const iconButtonStyle = {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: 28,
      height: 28,
      padding: 0,
      border: '1px solid var(--dsw-alias-border-l1)',
      borderRadius: 999,
      background: 'transparent',
      color: 'var(--dsw-alias-label-secondary)',
      cursor: 'pointer',
      flex: '0 0 auto',
    }

    function LiveVoiceButton(props) {
      const { t, useInput, inputActions, sessionId, startLive, pushLive, finishLive, cancelLive } = props
      const input = useInput((snapshot) => snapshot)
      const inputRef = useRef(input)
      const inputActionsRef = useRef(inputActions)
      const tRef = useRef(t)
      const sessionRef = useRef(undefined)
      const finishRef = useRef(undefined)
      const [phase, setPhase] = useState('idle')
      const [error, setError] = useState('')
      inputRef.current = input
      inputActionsRef.current = inputActions
      tRef.current = t

      const errorText = useCallback((failure) => {
        const code = failure && typeof failure.code === 'string' ? failure.code : ''
        if (code === 'permission' || code === 'device' || code === 'busy' || code === 'unavailable') {
          return tRef.current(`capture.${code}`)
        }
        const message = failure instanceof Error ? failure.message : String(failure)
        if (/Prepare TinyASR/i.test(message)) return tRef.current('notReady')
        return tRef.current('failed', { message })
      }, [])

      const applyText = useCallback((session, text) => {
        if (!session || session.finished || session.conflict) return false
        if (!session.baseSet) return false
        if (inputRef.current.draft !== session.expected) {
          session.conflict = true
          session.finished = true
          if (sessionRef.current === session) sessionRef.current = undefined
          setPhase('error')
          setError(tRef.current('draftChanged'))
          void session.capture.stop().catch(() => {})
          void session.controller.cancel()
          return false
        }
        const nextDraft = session.prefix + text + session.suffix
        if (nextDraft !== session.expected) {
          session.expected = nextDraft
          session.inputActions.setDraft(nextDraft)
          inputRef.current = { ...inputRef.current, draft: nextDraft }
        }
        return true
      }, [])

      const handleSessionError = useCallback((session, failure) => {
        if (session.finished) return
        session.finished = true
        if (sessionRef.current === session) sessionRef.current = undefined
        clearTimeout(session.timer)
        setPhase('error')
        setError(errorText(failure))
        void session.capture.stop().catch(() => {})
        void session.controller.cancel()
      }, [errorText])

      const finish = useCallback(async () => {
        const session = sessionRef.current
        if (!session || session.finished || session.finishing) return
        session.finishing = true
        clearTimeout(session.timer)
        setPhase('finishing')
        try {
          await session.capture.stop()
          const finalText = await session.controller.finish()
          if (session.finished) return
          if (!applyText(session, finalText)) return
          session.finished = true
          if (sessionRef.current === session) sessionRef.current = undefined
          setPhase('idle')
          setError('')
        } catch (failure) {
          if (!session.finished) handleSessionError(session, failure)
        }
      }, [applyText, handleSessionError])
      finishRef.current = finish

      const cancel = useCallback(async () => {
        const session = sessionRef.current
        if (!session || session.finished) return
        session.finished = true
        clearTimeout(session.timer)
        if (sessionRef.current === session) sessionRef.current = undefined
        setPhase('finishing')
        await session.controller.cancel().catch(() => {})
        await session.capture.stop().catch(() => {})
        if (!session.conflict && session.baseSet && session.expected !== session.originalDraft) {
          session.inputActions.setDraft(session.originalDraft)
          inputRef.current = { ...inputRef.current, draft: session.originalDraft }
        }
        setPhase('idle')
        setError('')
      }, [])

      const start = useCallback(async () => {
        if (sessionRef.current || inputRef.current.phase !== 'plain') return
        setError('')
        setPhase('requesting')
        const session = {
          sessionId,
          finished: false,
          finishing: false,
          conflict: false,
          baseSet: false,
          originalDraft: inputRef.current.draft,
          expected: inputRef.current.draft,
          prefix: '',
          suffix: '',
          inputActions: inputActionsRef.current,
          timer: undefined,
          capture: undefined,
          controller: undefined,
        }
        session.controller = new LiveSession({
          startLive,
          pushLive,
          finishLive,
          cancelLive,
          onText: (text) => { applyText(session, text) },
          onError: (failure) => { handleSessionError(session, failure) },
        })
        session.capture = new PcmCapture()
        sessionRef.current = session
        try {
          await session.controller.start()
          if (session.finished) {
            await session.controller.cancel()
            return
          }
          await session.capture.start((chunk) => { session.controller.enqueue(chunk) })
          if (session.finished) {
            await session.capture.stop().catch(() => {})
            return
          }
          const span = inputActionsRef.current.captureInsertion()
          const draft = inputRef.current.draft
          session.originalDraft = draft
          session.expected = draft
          session.prefix = draft.slice(0, span.start)
          session.suffix = draft.slice(span.end)
          session.baseSet = true
          session.controller.resume()
          setPhase('recording')
          session.timer = setTimeout(() => { void finishRef.current?.() }, MAX_RECORDING_MS)
        } catch (failure) {
          if (!session.finished) handleSessionError(session, failure)
        }
      }, [applyText, handleSessionError, sessionId])

      useEffect(() => {
        const session = sessionRef.current
        if (!session || session.finished || !session.baseSet) return
        if (input.draft !== session.expected) {
          session.conflict = true
          session.finished = true
          if (sessionRef.current === session) sessionRef.current = undefined
          clearTimeout(session.timer)
          setPhase('error')
          setError(tRef.current('draftChanged'))
          void session.capture.stop().catch(() => {})
          void session.controller.cancel()
        }
      }, [input.draft])

      useEffect(() => {
        const capturedSessionId = sessionId
        return () => {
          const session = sessionRef.current
          if (!session || session.sessionId !== capturedSessionId || session.finished) return
          session.finished = true
          clearTimeout(session.timer)
          sessionRef.current = undefined
          void session.controller.cancel()
          void session.capture.stop()
          if (!session.conflict && session.baseSet && session.expected !== session.originalDraft) {
            session.inputActions.setDraft(session.originalDraft)
          }
        }
      }, [sessionId])

      const recording = phase === 'recording'
      const disabled = input.phase !== 'plain'
      if (recording || phase === 'finishing') {
        return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 } },
          h('button', {
            type: 'button', style: iconButtonStyle, title: t('cancel'), 'aria-label': t('cancel'), onClick: cancel,
          }, h(CloseIcon)),
          h('span', {
            role: 'status',
            style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, whiteSpace: 'nowrap' },
          }, phase === 'finishing' ? t('finishing') : t('listening')),
          recording && h('button', {
            type: 'button', style: iconButtonStyle, title: t('stop'), 'aria-label': t('stop'), onClick: () => { void finish() },
          }, h(StopIcon)),
        )
      }
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 } },
        h('button', {
          type: 'button',
          style: { ...iconButtonStyle, color: phase === 'requesting' ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-brand-primary)' },
          title: t('start'),
          'aria-label': t('start'),
          disabled: disabled || phase === 'requesting',
          onMouseDown: (event) => { event.preventDefault() },
          onClick: () => { void start() },
        }, h(LiveIcon)),
        phase === 'requesting'
          ? h('span', { role: 'status', style: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, whiteSpace: 'nowrap' } }, t('requesting'))
          : error
            ? h('span', {
              role: 'status',
              title: error,
              style: {
                color: 'var(--dsw-alias-state-error-primary)', fontSize: 12, maxWidth: 280,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              },
            }, error)
            : null,
      )
    }

    return {
      inject: ['slots', 'locale', 'connection'],
      __test: { TranscriptState, encodePcm16Base64, wordsToText },
      apply(ctx) {
        // The shared Remote gateway is used for the streaming commands; React
        // is supplied by the page's module table, with no bundled framework.
        ctx.effect(() => ctx.locale.register(NS, DICTIONARIES))
        const call = async (method, args, signal) => {
          const response = await ctx.connection.rpc.call(
            '/api', `tinyasrLive/${method}`, { args }, signal,
          )
          if (response === null || typeof response !== 'object') {
            throw new Error('Empty response from the TinyASR live service')
          }
          if (response.ok === true) return response.value
          const message = response.error && typeof response.error.message === 'string'
            ? response.error.message
            : 'TinyASR live request was rejected'
          throw new Error(message)
        }
        const actions = {
          startLive: (language, signal) => call('start', { language }, signal),
          pushLive: (pcm16Base64, signal) => call('push', { pcm16Base64 }, signal),
          finishLive: (signal) => call('finish', {}, signal),
          cancelLive: (signal) => call('cancel', {}, signal),
        }
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'tinyasr-live-input',
          order: 20,
          locale: NS,
          inject: () => actions,
        }, LiveVoiceButton))
      },
    }
  },
})
