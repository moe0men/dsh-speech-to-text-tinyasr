/** Verified release assets for the local TinyASR worker. */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, readFileSync } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'

const manifest = JSON.parse(readFileSync(new URL('../runtime/releases.json', import.meta.url), 'utf8'))

/** Pinned release description shipped with this plugin version. */
export function releaseManifest() {
  return manifest
}

/** Fail before download when this package has no worker for the current platform. */
export function assertSupportedPlatform() {
  const current = `${process.platform}-${process.arch}`
  if (manifest.worker.platform !== current) {
    throw new Error(`TinyASR worker is available for ${manifest.worker.platform}, not ${current}`)
  }
}

/**
 * Resolve managed cache paths. The same roots are used by inspection, download,
 * and worker startup so a partially prepared runtime never points at strangers.
 * @param {string} dataRoot - absolute provider cache directory.
 */
export function runtimePaths(dataRoot) {
  assertSupportedPlatform()
  const modelRoot = join(dataRoot, 'models', manifest.models.tag)
  const fileFor = (role) => {
    const file = manifest.models.files.find((candidate) => candidate.role === role)
    return file === undefined ? undefined : join(modelRoot, file.file)
  }
  return {
    worker: join(dataRoot, 'workers', manifest.worker.tag, manifest.worker.file),
    modelRoot,
    model: fileFor('model'),
    vad: fileFor('vad'),
    para: fileFor('para'),
  }
}

async function sha256File(path, signal) {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(path, { signal })) digest.update(chunk)
  return digest.digest('hex')
}

async function matches(path, bytes, sha256, signal) {
  signal.throwIfAborted()
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size !== bytes) return false
    return await sha256File(path, signal) === sha256
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

async function checkFile(path, bytes, sha256, signal) {
  if (!await matches(path, bytes, sha256, signal)) {
    throw new Error(`TinyASR file is missing or corrupted: ${path}`)
  }
}

/**
 * Download one release asset to a unique temporary file and verify its size
 * and SHA-256. The caller decides whether to rename or decompress the result.
 * @returns the verified temporary path.
 */
async function downloadToTemp(asset, directory, label, signal, onProgress) {
  await mkdir(directory, { recursive: true })
  const partial = join(directory, `${label}.${randomUUID()}.download`)
  let keep = false
  let response
  try {
    response = await fetch(asset.url, { signal, redirect: 'follow' })
    if (!response.ok || response.body === null) {
      await response.body?.cancel()
      throw new Error(`TinyASR download failed for ${label}: HTTP ${response.status}`)
    }
    const digest = createHash('sha256')
    let completed = 0
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        completed += chunk.length
        if (completed > asset.bytes) {
          callback(new Error(`TinyASR download exceeded the expected size for ${label}`))
          return
        }
        digest.update(chunk)
        onProgress?.(completed, asset.bytes)
        callback(null, chunk)
      },
    })
    onProgress?.(0, asset.bytes)
    await pipeline(response.body, meter, createWriteStream(partial, { flags: 'wx', mode: 0o600 }), { signal })
    if (completed !== asset.bytes || digest.digest('hex') !== asset.sha256) {
      throw new Error(`TinyASR download integrity check failed for ${label}`)
    }
    keep = true
    return partial
  } catch (error) {
    await response?.body?.cancel().catch(() => {})
    throw error
  } finally {
    if (!keep) await rm(partial, { force: true }).catch(() => {})
  }
}

async function downloadWorker(paths, signal, report) {
  const worker = manifest.worker
  if (await matches(paths.worker, worker.bytes, worker.sha256, signal)) return
  const directory = dirname(paths.worker)
  const partial = await downloadToTemp(worker, directory, worker.file, signal, (completed, total) => {
    report?.({ phase: 'downloading', step: 'load', resource: worker.file, completedBytes: completed, totalBytes: total })
  })
  try {
    await rm(paths.worker, { force: true })
    await rename(partial, paths.worker)
  } finally {
    await rm(partial, { force: true })
  }
}

async function downloadModelFile(file, directory, step, signal, report) {
  const destination = join(directory, file.file)
  if (await matches(destination, file.bytes, file.sha256, signal)) return
  let archive
  let unpacked
  try {
    archive = await downloadToTemp({
      url: file.url, bytes: file.archiveBytes, sha256: file.archiveSha256,
    }, directory, file.archive, signal, (completed, total) => {
      report?.({ phase: 'downloading', step, resource: file.archive, completedBytes: completed, totalBytes: total })
    })
    unpacked = join(directory, `${file.file}.${randomUUID()}.unpack`)
    await pipeline(createReadStream(archive), createGunzip(), createWriteStream(unpacked, { flags: 'wx', mode: 0o600 }), { signal })
    await checkFile(unpacked, file.bytes, file.sha256, signal)
    await rm(destination, { force: true })
    await rename(unpacked, destination)
  } finally {
    if (archive !== undefined) await rm(archive, { force: true })
    if (unpacked !== undefined) await rm(unpacked, { force: true })
  }
}

async function verifyModels(paths, signal) {
  for (const file of manifest.models.files) {
    const path = join(paths.modelRoot, file.file)
    await checkFile(path, file.bytes, file.sha256, signal)
  }
}

async function verifyAll(paths, signal) {
  const worker = manifest.worker
  await checkFile(paths.worker, worker.bytes, worker.sha256, signal)
  await verifyModels(paths, signal)
}

/**
 * Inspect the cache without downloading, writing, or starting a process.
 * @returns resolved paths when every runtime file is intact; otherwise undefined.
 */
export async function inspectRuntime(dataRoot, signal) {
  const paths = runtimePaths(dataRoot)
  try {
    await verifyAll(paths, signal)
    signal.throwIfAborted()
    return paths
  } catch {
    signal.throwIfAborted()
    return undefined
  }
}

/**
 * Download missing assets, decompress models, verify everything, then report
 * the paths consumed by the worker manager.
 */
export async function prepareRuntime(dataRoot, signal, report) {
  const paths = runtimePaths(dataRoot)
  const directory = paths.modelRoot
  await mkdir(directory, { recursive: true })
  await mkdir(dirname(paths.worker), { recursive: true })

  report?.({ phase: 'checking', step: 'model', startedAt: Date.now() })
  for (const file of manifest.models.files.filter((item) => item.role !== 'vad')) {
    await downloadModelFile(file, directory, 'model', signal, report)
  }

  report?.({ phase: 'checking', step: 'vad', startedAt: Date.now() })
  for (const file of manifest.models.files.filter((item) => item.role === 'vad')) {
    await downloadModelFile(file, directory, 'vad', signal, report)
  }

  report?.({ phase: 'checking', step: 'verify', startedAt: Date.now() })
  await verifyModels(paths, signal)
  signal.throwIfAborted()

  report?.({ phase: 'checking', step: 'load', startedAt: Date.now() })
  await downloadWorker(paths, signal, report)
  await verifyAll(paths, signal)
  signal.throwIfAborted()
  return paths
}
