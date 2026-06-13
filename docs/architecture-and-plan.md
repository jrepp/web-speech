# Architecture and Plan

Last updated: 2026-06-13

## Goals

This project is a browser-local speech test page. The main goals are:

- Test local TTS and STT models that can run in the browser.
- Prefer permissive, commercially usable, or otherwise unencumbered model licenses.
- Exercise Safari specifically, because it exposed worker, loading, and timeout issues.
- Build durable profiling hooks through Safari MCP instead of relying only on manual UI testing.
- Support incremental behavior where practical: streaming TTS playback and partial STT transcripts.

## Current Architecture

The app is currently a Vite single page application with a working TTS path and a first STT file-transcription path.

| Layer | File | Responsibility |
| --- | --- | --- |
| HTML UI | `index.html` | TTS prompt, voice selector, dtype selector, speed control, load/generate/stream actions, metrics, audio player |
| Main controller | `src/main.js` | DOM state, model state, operation state, worker RPC, audio playback scheduling, WAV download generation |
| TTS worker | `src/tts-worker.js` | Kokoro model load, text tokenization, generation, sentence-incremental streaming, debug events |
| STT worker | `src/stt-worker.js` | Transformers.js ASR model load, file transcription, debug events |
| Safari MCP hooks | `src/safariMcpHooks.js` | Debug/profiling hooks exposed on `window.__safariMcp` |
| Vite config | `vite.config.js` | Dev/preview headers, including COOP/COEP |

## Current TTS Behavior

TTS uses `onnx-community/Kokoro-82M-v1.0-ONNX` through `kokoro-js`.

Important implementation details:

- The model runs in `src/tts-worker.js`, not on the main thread.
- The main thread sends worker requests with monotonically increasing request IDs.
- The worker rejects concurrent generate/stream operations using `activeOperation`.
- The worker joins duplicate in-flight loads for the same model key.
- The worker rejects conflicting loads for different model keys.
- The main thread restarts the worker when the selected dtype/model key changes.
- Restarting the worker is intentional: changing dtype while reusing the same ONNX/Kokoro runtime caused Safari failures.
- Streaming is sentence-incremental: the worker splits text into sentence chunks, generates each chunk, and posts raw PCM frames back as soon as each chunk completes.
- The main thread schedules each PCM chunk through `AudioContext` and also accumulates chunks into a final downloadable WAV.

The TTS path currently bypasses Kokoro's higher-level `tts.generate()` and `tts.stream()` paths in Safari. Instead it uses:

```js
const { input_ids } = tts.tokenizer(text, { truncation: true });
const audio = await tts.generate_from_ids(input_ids, { voice, speed });
```

This was chosen because the higher-level phonemization path hung before producing audio in Safari. The direct-tokenizer path is less linguistically correct than full phonemization, but it gives us a working browser-local inference baseline and lets us profile worker/runtime behavior.

## Phonemization Investigation

An isolated phonemizer worker was added in `src/phonemizer-worker.js` to test full browser phonemization separately from Kokoro model inference.

Implemented behavior:

- TTS UI has a `Text processing` selector:
  - `direct tokenizer - Safari fallback`
  - `full phonemization - experimental`
- Safari MCP exposes `profilePhonemization`.
- Phonemization runs in its own worker and is timeout-protected.
- Timeout failure restarts only the phonemizer worker, not the loaded Kokoro worker.
- `profileSynthesis` can request `mode: "phonemized"` to phonemize text before calling `generate_from_ids`.
- `streamSynthesis` can request `mode: "phonemized"` to use Kokoro's internal per-sentence phonemized path.

Test results on 2026-06-13:

- `phonemizer` works under Node:
  - `phonemize("Hello world.", "en-us")` completed in about 54 ms.
- The same package hangs in Safari:
  - Isolated worker posted `phonemize-start`.
  - No completion or error event followed.
  - `en-us` timed out after 30 seconds.
  - `en` timed out after 15 seconds.
  - Safari console showed no error.

Current conclusion:

- The failure is inside the browser/Safari execution of the `phonemizer`/eSpeak Emscripten path, not inside Kokoro ONNX inference.
- The current Safari-compatible production path remains direct tokenization.
- Full phonemization remains available as an experimental mode, but timeout handling is required.

Likely next options:

- Patch or fork `phonemizer`/eSpeak WASM for Safari compatibility.
- Try a different eSpeak NG WASM build with explicit browser initialization control.
- Use a lightweight JS-only English G2P fallback for local testing.
- Use a small permissively licensed neural G2P model in ONNX/Transformers.js if one fits browser constraints.
- Keep server-side or build-time phonemization as an optional non-browser fallback, while preserving the browser-local direct-tokenizer path.

## State Machine

The current app has two state concepts:

| State | Values | Meaning |
| --- | --- | --- |
| `modelState.status` | `idle`, `loading`, `ready`, `error` | Lifecycle of the selected model key in the UI/controller |
| `operationState.status` | `idle`, `generating`, `streaming` | Active inference operation |

The intended invariant is:

- A model may be loading only once for a given key.
- A loaded model is valid only for its model key.
- A model key change invalidates current readiness and restarts the worker.
- Only one active inference operation may run per worker.
- UI controls are disabled while loading or inference is active.

This state-machine pattern should be reused for STT rather than reimplemented ad hoc.

## Safari MCP Debug Surface

The current app exposes `window.__safariMcp` hooks:

| Hook | Type | Purpose |
| --- | --- | --- |
| `inspectTtsState` | read-only | Return compact browser, model, UI, audio, timing, and error state |
| `validateSynthesisReady` | read-only | Check whether synthesis can run |
| `inspectWorkerEvents` | read-only | Return recent worker debug/progress events |
| `loadModel` | write | Load the selected Kokoro dtype |
| `profileSynthesis` | write | Run a full generate operation and return timing/audio metadata |
| `streamSynthesis` | write | Run sentence-incremental streaming and return timing/chunk metadata |
| `debugGenerateFromPhonemes` | write | Bypass normal text handling and run from a supplied phoneme string |

These hooks are part of the architecture, not temporary debug code. They let us reproduce browser behavior, inspect worker events, and profile loading/inference without relying on manual clicks.

## STT Model Options

| Option | Browser Path | License / Encumbrance | Pros | Cons | Recommendation |
| --- | --- | --- | --- | --- | --- |
| `onnx-community/whisper-tiny.en` or `Xenova/whisper-tiny.en` | Transformers.js `automatic-speech-recognition` pipeline over ONNX/WASM | Whisper tiny.en model card lists `apache-2.0` | Small, common, good first baseline, straightforward Transformers.js path | English-only, not inherently low-latency unless we chunk audio ourselves | Start here |
| Whisper base/base.en ONNX | Transformers.js ASR pipeline | Verify exact converted repo before shipping | Better accuracy than tiny | Larger download and slower Safari inference | Add as quality comparison |
| Moonshine English tiny/base | Native Moonshine stack or ONNX path if practical | Moonshine repo says English models are MIT | Designed for live transcription and low latency | Browser integration risk is higher than Whisper | Phase two |
| Vosk/Kaldi WASM | Vosk browser/WASM path | Vosk API is Apache-2.0 | Mature offline STT fallback | Separate runtime and model API, not Transformers.js | Keep as fallback/comparison |

## Current STT Behavior

STT currently uses Transformers.js `pipeline("automatic-speech-recognition", modelId, options)` in `src/stt-worker.js`.

Implemented behavior:

- The UI supports `Xenova/whisper-tiny.en` and `Xenova/whisper-base.en`.
- The UI currently exposes only `q4` for STT.
- Safari testing found `Xenova/whisper-tiny.en:q8` fails in ONNX Runtime with a missing quantization scale error, so q8/fp32 are not offered for STT until a compatible model artifact is selected.
- STT model loading runs in a dedicated worker.
- Same-key in-flight loads are joined.
- Conflicting in-flight loads are rejected.
- Model/dtype changes restart the STT worker.
- File input audio and microphone recordings are decoded on the main thread.
- Decoded audio is mixed to mono and linearly resampled to 16 kHz before worker transcription.
- Safari MCP can run `profileTranscription` against either a selected file or the current generated TTS WAV via `source: "tts-audio"`.
- The UI can enable the microphone, record a clip through `MediaRecorder`, and transcribe that recording through the same Whisper worker path via `source: "mic"`.
- Live microphone STT uses Web Audio PCM frames, a rolling 16 kHz buffer, and repeated Whisper decodes over the most recent window.
- Live Whisper decoding uses `WhisperTextStreamer` in the STT worker. Decoder token/text events are posted to the UI while `model.generate()` is still running, then the normal final result resolves. This is true decoder-token streaming for each audio window; the Whisper encoder still runs on complete windows rather than individual audio frames.
- Each live STT session records model identity, sample rates, buffer/window settings, capture duration, audio-process events, trimmed rolling-buffer audio, decode attempts, skipped decode reasons, streamed token/text events, worker/wall latency, decode history, and real-time factor.

The current STT path is file-first. Microphone capture and partial transcript streaming are intentionally deferred until model load, model switching, and deterministic file transcription are stable in Safari.

References:

- Transformers.js pipeline docs: https://huggingface.co/docs/transformers.js/en/pipelines
- Whisper tiny.en model card: https://huggingface.co/openai/whisper-tiny.en
- Moonshine repository: https://github.com/moonshine-ai/moonshine
- Vosk API license: https://github.com/alphacep/vosk-api/blob/master/COPYING

## Target Architecture

The target shape is two speech domains sharing the same control discipline:

```text
Browser UI
├─ TTS panel
│  ├─ TTS controller
│  ├─ tts-worker.js
│  └─ Kokoro model state + synthesis operation state
│
├─ STT panel
│  ├─ STT controller
│  ├─ stt-worker.js
│  └─ ASR model state + transcription operation state
│
└─ Safari MCP hooks
   ├─ app/browser inspection
   ├─ TTS load/profile/debug hooks
   └─ STT load/profile/debug hooks
```

## Adaptation Plan

| Step | Change | Reason |
| --- | --- | --- |
| 1 | Split runtime state into explicit `tts` and `stt` domains | Avoid coupling STT state to current TTS-only names such as `loadedKey`, `busy`, and `model` |
| 2 | Extract a small worker-controller pattern | Both paths need request IDs, pending promise tracking, worker restart, model-key validation, and exclusive operations |
| 3 | Preserve TTS behavior while moving it behind the shared controller shape | Keep the Safari fixes intact while improving structure |
| 4 | Add `src/stt-worker.js` | Done: ASR model loading and inference run off the main thread |
| 5 | Add `@huggingface/transformers` | Done: required for browser-local Whisper/ONNX ASR pipelines |
| 6 | Add STT UI | Done for model selector, dtype selector, file input, transcript output, and timings |
| 7 | Implement file transcription first | Done: deterministic input makes Safari debugging easier |
| 8 | Implement microphone capture and chunked transcription | Enables incremental STT experiments and partial transcript timing |
| 9 | Extend Safari MCP hooks | Add `inspectSttState`, `loadSttModel`, `profileTranscription`, `streamTranscription`, and STT worker event inspection |
| 10 | Build a comparison table in runtime state | Compare load time, first partial transcript time, final transcript time, model key, dtype, and browser facts |

## Proposed Shared Controller Rules

Each speech domain should follow the same lifecycle contract:

- Model key is explicit and stable, for example `tts:kokoro:q4` or `stt:whisper-tiny.en:q4`.
- `loadModel(key)` is idempotent for an already-ready matching key.
- Same-key in-flight loads are joined.
- Different-key in-flight loads are rejected or require a worker reset.
- Model key changes restart the worker unless the underlying runtime proves it can safely unload/reload.
- Inference operations are exclusive per worker.
- Main-thread UI disabled state derives from domain state, not scattered flags.
- Worker debug events are bounded and inspectable.
- Errors are serialized into runtime state and surfaced through Safari MCP.

## STT Implementation Notes

For the first STT pass:

- Use Transformers.js `pipeline("automatic-speech-recognition", modelId, options)`. Done.
- Start with Whisper tiny English ONNX. Done.
- Use q4 as the initial STT dtype. Done.
- Keep file transcription separate from microphone streaming. Done.
- Normalize audio before sending it to the worker:
  - Decode with `AudioContext.decodeAudioData` on the main thread, or pass file data to the worker and decode where supported.
  - Resample to 16 kHz if needed.
  - Send mono `Float32Array` PCM to the worker.
- Return structured transcription results:
  - `text`
  - `loadMs`
  - `transcribeMs`
  - `audioSeconds`
  - `modelKey`
  - `dtype`
  - optional partial segments when available

For streaming STT:

- Capture microphone audio through `getUserMedia`. Done for clip recording and live STT.
- Use an `AudioWorklet` if the browser path is stable; otherwise start with `MediaRecorder` chunks. Current live baseline uses `ScriptProcessorNode` for Safari-compatible PCM capture and periodically decodes a rolling window.
- Buffer chunks into windows suitable for the selected model.
- Emit partial transcripts through worker messages.
- Track time to first partial transcript separately from final transcription time.

## Verification Checklist

Before considering the STT adaptation complete:

- `npm run build` passes.
- TTS load/generate/stream still works after refactoring.
- TTS dtype switching still restarts the worker and does not fail in Safari.
- STT model load rejects conflicting concurrent loads.
- STT file transcription works in Safari.
- STT model switching works after at least one successful transcription.
- Safari MCP can inspect both TTS and STT state.
- Safari MCP can run a scripted STT transcription profile.
- Worker event logs contain enough phase data to diagnose load, decode, preprocess, inference, and postprocess time.
