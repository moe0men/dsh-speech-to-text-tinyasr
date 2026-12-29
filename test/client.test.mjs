import test from 'node:test'
import assert from 'node:assert/strict'

let loaded
globalThis.window = {
  __ModuleLoader__: {
    load(spec) { loaded = spec },
  },
}
await import('../client.js')

const fakeReact = {
  createElement() {},
  useCallback() {},
  useEffect() {},
  useRef() {},
  useState() {},
}
const plugin = loaded.factory((id) => {
  if (id === 'react') return fakeReact
  throw new Error(`unexpected client module: ${id}`)
})

test('client registers the expected services and live slot helpers', () => {
  assert.equal(loaded.id, 'dsh-speech-to-text-tinyasr')
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'connection'])
})

test('streaming events fold into committed and partial text', () => {
  const { TranscriptState } = plugin.__test
  const state = new TranscriptState()
  state.apply([{ type: 'partial', open: [], tail: [{ text: 'Привет', join: false }] }])
  assert.equal(state.text, 'Привет')
  state.apply([
    { type: 'commit', words: [{ text: 'Привет', join: false }] },
    { type: 'partial', open: [], tail: [{ text: 'мир', join: false }] },
  ])
  assert.equal(state.text, 'Привет мир')
  state.apply([{ type: 'commit', words: [{ text: 'мир', join: false }] }])
  state.apply([{ type: 'replace', words: [{ text: 'Привет, мир!', join: false }] }])
  state.finish()
  assert.equal(state.text, 'Привет, мир!')
})

test('PCM16 chunk encoding is little-endian canonical PCM', () => {
  const decoded = Buffer.from(plugin.__test.encodePcm16Base64([
    new Float32Array([0, 0.5, -0.5, 1, -1]),
  ]), 'base64')
  assert.equal(decoded.length, 10)
  assert.equal(decoded.readInt16LE(0), 0)
  assert.equal(decoded.readInt16LE(2), 16384)
  assert.equal(decoded.readInt16LE(4), -16384)
  assert.equal(decoded.readInt16LE(6), 32767)
  assert.equal(decoded.readInt16LE(8), -32768)
})
