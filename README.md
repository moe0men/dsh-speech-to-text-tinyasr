# dsh-speech-to-text-tinyasr

Local speech recognition for DeepSeek Harness using
[TinyASR](https://github.com/dkaraush/tinyasr) through the fork
[moe0men/tinyasr](https://github.com/moe0men/tinyasr).

This repository is a Host-only DSH bundle. It registers one additional
recognizer, `tinyasr-local`, in the built-in `speechToText` service. It does
not replace the built-in microphone interface, speech API, or the official
cloud/SenseVoice providers.

## Requirements

- DeepSeek Harness `0.4.0-rc.1` or a compatible `0.4.x` release.
- Windows x64. Other platforms are not released yet.
- The official **Voice input** bundle installed and enabled. The microphone
  button is owned by its UI/API plugins; if those rows are disabled in the
  profile, enable them separately.

## Install

Clone this repository and install the directory as a local DSH plugin:

```sh
git clone https://github.com/moe0men/dsh-speech-to-text-tinyasr.git
```

In DSH open **Plugins** → **Add plugin** and choose the cloned directory, or
use the plugin manager's local bundle installation. There are no npm
dependencies or install scripts.

The bundle inserts the provider with:

- provider id `tinyasr-local`;
- default language hint `ru`;
- cache root `dshHomePath('speech-to-text', 'tinyasr')`.

It registers the provider but does not change your speech preferences. Select
`TinyASR (en-ru-uk)` and the desired language in the official **Voice input**
bundle details; DSH saves that choice through its own settings service.

## First use

Open the official **Voice input** bundle details. The new provider appears in
the recognizer list. Choose `TinyASR (en-ru-uk)`, choose the language (`ru` for
Russian), and press **Download and prepare**.
The provider downloads these pinned assets:

- `worker-v0.1.0` → `tinyasr-worker-win32-x64.exe`;
- `models-v2` → `en-ru-uk.tzf.gz`, `silero_vad.onnx.gz`, `tinypar.tpar.gz`.

Both workers and models come from
[moe0men/tinyasr releases](https://github.com/moe0men/tinyasr/releases).
Every download is verified by byte length and SHA-256. The compressed model
files are decompressed, and the decompressed files are checked by their own
pinned SHA-256. The worker runs only after verification succeeds.

The cache layout is:

```text
<DSH home>/speech-to-text/tinyasr/
  workers/worker-v0.1.0/tinyasr-worker-win32-x64.exe
  models/models-v2/en-ru-uk.tzf
  models/models-v2/silero_vad.onnx
  models/models-v2/tinypar.tpar
```

After preparation, use the built-in microphone button in the composer. Stop
recording to insert the final transcript into the draft for review.

## Behaviour and limits

- Audio is processed locally by a managed child process. Nothing is sent to a
  cloud service by this provider.
- Supported language hints are `auto`, `ru`, `en`, and `uk`. `auto` currently
  means the configured `defaultLanguage`, which is `ru`. There is no spoken
  language identification yet.
- Only complete recordings are supported. DSH's current speech service has a
  final-transcript contract, so this version does not show live captions while
  speaking. The worker protocol is versioned for a future streaming mode.
- The worker is stopped after five minutes idle by default. The prepared
  models stay cached. The worker restarts on the next recording.
- Cancellation or a worker failure terminates the process. The next
  recording starts a fresh one.
- If the worker executable is updated later, a new release tag must be pinned
  in `runtime/releases.json`; the provider never follows `latest`.

## Configuration

The bundle supplies the defaults. To override them, edit the
`speech-to-text-tinyasr` row's config in the DSH profile:

| Field | Default | Meaning |
| --- | --- | --- |
| `providerId` | `tinyasr-local` | Registered id, never `auto` |
| `dataRoot` | DSH home `speech-to-text/tinyasr` | Absolute cache directory |
| `defaultLanguage` | `ru` | Language used for the `auto` hint |
| `threads` | `2` | TinyASR CPU worker threads |
| `beam` | `4` | Full-context decoding beam |
| `maxAudioBytes` | `4194304` | Largest accepted WAV |
| `prepareTimeoutMs` | `900000` | Download/load deadline |
| `inferenceTimeoutMs` | `120000` | One transcription deadline |
| `idleTimeoutMs` | `300000` | Worker idle release; `0` keeps it warm |
| `maxPending` | `4` | Bounded serial transcription queue |

## Development

The plugin uses only Node.js built-ins and native `fetch`. Node.js 22+ is
recommended. The bundled provider is plain ESM, with no build step.

```sh
node --test
```

The worker and model releases are built and published by the fork's GitHub
Actions workflows. This plugin repository only pins their release URLs,
lengths, and SHA-256 values.

## Licenses

The plugin code is MIT. TinyASR and its model files are Apache-2.0 from the
upstream project; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
