import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const manifest = JSON.parse(readFileSync(new URL('../runtime/releases.json', import.meta.url), 'utf8'))

test('worker release is pinned to a concrete tag, platform and checksum', () => {
  assert.equal(manifest.worker.platform, 'win32-x64')
  assert.equal(manifest.worker.protocol, 2)
  assert.match(manifest.worker.tag, /^worker-v\d+\.\d+\.\d+$/)
  assert.match(manifest.worker.url, /\/releases\/download\/worker-v\d+\.\d+\.\d+\//)
  assert.doesNotMatch(manifest.worker.url, /\/latest\//)
  assert.match(manifest.worker.sha256, /^[0-9a-f]{64}$/)
  assert.ok(manifest.worker.bytes > 0)
})

test('model set carries all required roles, hashes and sizes', () => {
  assert.match(manifest.models.tag, /^models-v\d+$/)
  assert.deepEqual(manifest.models.languages, ['auto', 'ru', 'en', 'uk'])
  assert.deepEqual(manifest.models.files.map((file) => file.role).sort(), ['model', 'para', 'vad'])
  for (const file of manifest.models.files) {
    assert.match(file.url, new RegExp(`/releases/download/${manifest.models.tag}/`))
    assert.match(file.archiveSha256, /^[0-9a-f]{64}$/)
    assert.match(file.sha256, /^[0-9a-f]{64}$/)
    assert.ok(file.archiveBytes > 0)
    assert.ok(file.bytes > 0)
  }
})
