# Browser Speech Lab

Local browser speech experiments for testing unencumbered text-to-speech and speech-to-text models under Safari, WebAssembly, and Transformers.js-style runtimes.

The current app is a Vite single page application with Kokoro TTS and a first STT path. It uses Web Workers for model loading and inference so Safari stays responsive, and exposes Safari MCP hooks for profiling and debugging.

## Current State

- TTS model: `onnx-community/Kokoro-82M-v1.0-ONNX` through `kokoro-js`.
- STT models: `Xenova/whisper-tiny.en` and `Xenova/whisper-base.en` through Transformers.js.
- Runtime: browser-local WebAssembly. TTS exposes `q4`, `q8`, and `fp32`; STT currently exposes only `q4` because Whisper q8 failed in Safari/ONNX Runtime testing.
- Inference isolation: `src/tts-worker.js`.
- STT inference isolation: `src/stt-worker.js`.
- STT input sources: uploaded audio files, generated TTS WAVs through Safari MCP, microphone recordings captured with `MediaRecorder`, and live microphone windows captured through Web Audio.
- Live STT decoder streaming: live microphone mode uses Transformers.js `WhisperTextStreamer` so decoder token/text events are emitted during each Whisper `generate()` call, before the final decode result resolves.
- Live STT metrics: each live microphone session records capture timing, rolling-buffer trimming, decode attempts/skips, streamed token/text events, worker latency, wall latency, and real-time factor for Safari MCP inspection.
- UI/controller: `src/main.js`.
- Safari MCP hooks: `src/safariMcpHooks.js`.
- Local dev server: `npm run dev`.
- Production build check: `npm run build`.

## Documentation

- [Architecture and Plan](docs/architecture-and-plan.md)

## Near-Term Direction

1. Preserve the working TTS state-machine and worker restart behavior.
2. Factor the model/operation lifecycle pattern so TTS and STT use the same control rules.
3. Test STT model loading and transcription in Safari.
4. Compare Whisper tiny English with Whisper base English.
5. Improve live microphone STT from rolling-window partials toward lower-latency chunked decoding.
