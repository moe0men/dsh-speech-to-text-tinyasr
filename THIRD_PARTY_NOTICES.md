# Third-party notices

This plugin downloads, verifies, and runs separate release assets from the
fork <https://github.com/moe0men/tinyasr>.

- **TinyASR** — <https://github.com/dkaraush/tinyasr>, licensed under
  Apache-2.0. The fork adds the `tinyasr-worker` executable and release
  workflows. Its release ships the upstream license and dependency notices.
- **TinyASR models** — the `en-ru-uk`, Silero VAD, and tinypar files are
  redistributed unmodified, gzip-compressed, from the upstream repository
  under Apache-2.0. The upstream README attributes training data to YODAS v3
  (ESPnet, CC BY 3.0) and voice activity detection to Silero VAD (MIT).

The Python package named `tinyasr` on PyPI is a separate third-party project
and is not used by this plugin.
