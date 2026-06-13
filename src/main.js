import "./styles.css";
import {
  addDebugEvent,
  createSafariMcpState,
  installSafariMcpHooks,
} from "./safariMcpHooks.js";
import { createWorkerClient } from "./workerRpc.js";

const elements = {
  audio: document.querySelector("#audio"),
  download: document.querySelector("#download"),
  dtype: document.querySelector("#dtype"),
  firstAudioTime: document.querySelector("#firstAudioTime"),
  generate: document.querySelector("#generate"),
  generateTime: document.querySelector("#generateTime"),
  load: document.querySelector("#load"),
  loadTime: document.querySelector("#loadTime"),
  progress: document.querySelector("#progress"),
  prompt: document.querySelector("#prompt"),
  sampleRate: document.querySelector("#sampleRate"),
  speed: document.querySelector("#speed"),
  speedValue: document.querySelector("#speedValue"),
  status: document.querySelector("#status"),
  stream: document.querySelector("#stream"),
  sttAudioLength: document.querySelector("#sttAudioLength"),
  sttChunkLength: document.querySelector("#sttChunkLength"),
  sttDecodeTime: document.querySelector("#sttDecodeTime"),
  sttDtype: document.querySelector("#sttDtype"),
  sttFile: document.querySelector("#sttFile"),
  sttLoad: document.querySelector("#sttLoad"),
  sttLoadTime: document.querySelector("#sttLoadTime"),
  sttMicEnable: document.querySelector("#sttMicEnable"),
  sttMicLive: document.querySelector("#sttMicLive"),
  sttMicRecord: document.querySelector("#sttMicRecord"),
  sttMicStatus: document.querySelector("#sttMicStatus"),
  sttMicTranscribe: document.querySelector("#sttMicTranscribe"),
  sttLiveStats: document.querySelector("#sttLiveStats"),
  sttModel: document.querySelector("#sttModel"),
  sttProgress: document.querySelector("#sttProgress"),
  sttStatus: document.querySelector("#sttStatus"),
  sttTranscribeTime: document.querySelector("#sttTranscribeTime"),
  transcribe: document.querySelector("#transcribe"),
  transcript: document.querySelector("#transcript"),
  ttsMode: document.querySelector("#ttsMode"),
  voice: document.querySelector("#voice"),
};

let loadedKey = "";
let audioUrl = "";
const runtimeState = createSafariMcpState();
let audioContext = null;
let nextChunkStartTime = 0;
let streamBuffers = [];
let streamStartTime = 0;
let streamPlaybackEnabled = true;

const modelState = {
  status: "idle",
  key: "",
  promise: null,
};
const operationState = {
  status: "idle",
  promise: null,
};
const sttModelState = {
  status: "idle",
  key: "",
  promise: null,
};
const sttOperationState = {
  status: "idle",
  promise: null,
};
const micState = {
  blob: null,
  chunks: [],
  liveDecodeInFlight: false,
  liveDecodePromise: null,
  liveSession: null,
  liveSampleCount: 0,
  liveSamples: [],
  liveSequence: 0,
  liveSink: null,
  liveSource: null,
  liveTimer: null,
  processor: null,
  mimeType: "",
  recorder: null,
  recordingStartedAt: 0,
  stream: null,
  timer: null,
};

const LIVE_STT_SAMPLE_RATE = 16000;
const LIVE_STT_MIN_SECONDS = 3;
const LIVE_STT_WINDOW_SECONDS = 12;
const LIVE_STT_MAX_SECONDS = 30;
const LIVE_STT_INTERVAL_MS = 3500;
const LIVE_STT_PROCESSOR_BUFFER_SIZE = 4096;

let ttsWorkerClient = null;
let phonemizerWorkerClient = null;
let sttWorkerClient = null;

const fallbackVoices = [
  ["af_heart", "American English, female, grade A"],
  ["af_bella", "American English, female, grade A-"],
  ["af_nicole", "American English, female, grade B-"],
  ["am_fenrir", "American English, male, grade C+"],
  ["am_michael", "American English, male, grade C+"],
  ["bf_emma", "British English, female, grade B-"],
  ["bm_george", "British English, male, grade C"],
];

for (const [name, element] of Object.entries(elements)) {
  if (!element) {
    throw new Error(`Missing required UI element: ${name}`);
  }
}

function syncControls() {
  const isBusy = modelState.status === "loading" || operationState.status !== "idle";
  const sttBusy = sttModelState.status === "loading" || sttOperationState.status !== "idle";
  const sttRecording = sttOperationState.status === "recording";
  const sttLive = sttOperationState.status === "live";
  const sttBlocked = sttModelState.status === "loading" || (sttOperationState.status !== "idle" && !sttRecording && !sttLive);
  runtimeState.busy = isBusy;
  runtimeState.loadedKey = modelState.status === "ready" ? modelState.key : "";
  runtimeState.model = {
    status: modelState.status,
    key: modelState.key,
    operation: operationState.status,
  };
  runtimeState.stt.busy = sttBusy;
  runtimeState.stt.model = {
    status: sttModelState.status,
    key: sttModelState.key,
    operation: sttOperationState.status,
  };

  elements.load.disabled = isBusy;
  elements.generate.disabled = isBusy;
  elements.stream.disabled = isBusy;
  elements.prompt.disabled = isBusy;
  elements.voice.disabled = isBusy;
  elements.dtype.disabled = isBusy;
  elements.ttsMode.disabled = isBusy;
  elements.speed.disabled = isBusy;
  elements.sttLoad.disabled = sttBusy;
  elements.transcribe.disabled = sttBusy;
  elements.sttFile.disabled = sttBusy;
  elements.sttMicEnable.disabled = sttBlocked || sttRecording || sttLive;
  elements.sttMicRecord.disabled = sttBlocked || sttLive || !micState.stream;
  elements.sttMicRecord.textContent = sttRecording ? "Stop recording" : "Start recording";
  elements.sttMicLive.disabled = sttModelState.status === "loading" || (sttOperationState.status !== "idle" && !sttLive);
  elements.sttMicLive.textContent = sttLive ? "Stop live STT" : "Start live STT";
  elements.sttMicTranscribe.disabled = sttBusy || !micState.blob;
  elements.sttModel.disabled = sttBusy;
  elements.sttDtype.disabled = sttBusy;
  elements.sttChunkLength.disabled = sttBusy;
}

function callTtsWorker(type, payload = {}) {
  return ttsWorkerClient.call(type, payload);
}

function callSttWorker(type, payload = {}, transfer = []) {
  return sttWorkerClient.call(type, payload, transfer);
}

function callPhonemizerWorker(type, payload = {}) {
  return phonemizerWorkerClient.call(type, payload);
}

function resetTtsWorker() {
  ttsWorkerClient.reset("TTS worker was restarted.");
}

function resetSttWorker() {
  sttWorkerClient.reset("STT worker was restarted.");
}

function resetPhonemizerWorker() {
  phonemizerWorkerClient.reset("Phonemizer worker was restarted.");
}

function setStatus(message) {
  runtimeState.status = message;
  elements.status.textContent = message;
}

function setSttStatus(message) {
  runtimeState.stt.status = message;
  elements.sttStatus.textContent = message;
}

function selectedModelKey(dtype = elements.dtype.value) {
  return `wasm:${dtype}`;
}

function selectedSttModelKey(modelId = elements.sttModel.value, dtype = elements.sttDtype.value) {
  return `${modelId}:${dtype}`;
}

function markModelIdle() {
  loadedKey = "";
  resetTtsWorker();
  modelState.status = "idle";
  modelState.key = "";
  modelState.promise = null;
  runtimeState.loadedKey = "";
  syncControls();
}

function markSttModelIdle() {
  resetSttWorker();
  sttModelState.status = "idle";
  sttModelState.key = "";
  sttModelState.promise = null;
  runtimeState.stt.lastProgress = null;
  syncControls();
}

async function runExclusive(operation, fn) {
  if (operationState.status !== "idle") {
    return { ok: false, reason: `busy:${operationState.status}` };
  }

  operationState.status = operation;
  syncControls();

  try {
    return await fn();
  } finally {
    operationState.status = "idle";
    operationState.promise = null;
    syncControls();
  }
}

async function runSttExclusive(operation, fn) {
  if (sttOperationState.status !== "idle") {
    return { ok: false, reason: `busy:${sttOperationState.status}` };
  }

  sttOperationState.status = operation;
  syncControls();

  try {
    return await fn();
  } finally {
    sttOperationState.status = "idle";
    sttOperationState.promise = null;
    syncControls();
  }
}

function isMicCaptureSupported() {
  return Boolean(navigator.mediaDevices?.getUserMedia);
}

function isMicRecordingSupported() {
  return Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
}

function selectRecordingMimeType() {
  const candidates = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/aac",
  ];

  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) || "";
}

function setMicStatus(message) {
  elements.sttMicStatus.textContent = message;
  runtimeState.stt.microphone.status = message;
}

function formatLiveStats(session) {
  if (!session) {
    return "";
  }

  const durationSeconds = session.durationMs / 1000;
  const avgWallMs = session.completedDecodes > 0 ? session.totalDecodeWallMs / session.completedDecodes : 0;
  const avgWorkerMs = session.completedDecodes > 0 ? session.totalWorkerMs / session.completedDecodes : 0;
  const realtimeFactor = session.decodedAudioSeconds > 0 ? session.totalWorkerMs / 1000 / session.decodedAudioSeconds : 0;

  return [
    `session ${session.id}`,
    `elapsed ${durationSeconds.toFixed(1)}s | captured ${session.capturedOutputSeconds.toFixed(1)}s | buffered ${session.currentBufferSeconds.toFixed(1)}s`,
    `decode ticks ${session.decodeAttempts} | done ${session.completedDecodes} | busy skips ${session.skippedBusy} | warmup skips ${session.skippedShort}`,
    `stream events text ${session.streamedTextEvents} | token events ${session.streamedTokenEvents} | tokens ${session.streamedTokensTotal}`,
    `worker avg ${avgWorkerMs.toFixed(0)}ms | wall avg ${avgWallMs.toFixed(0)}ms | max ${session.maxDecodeWallMs.toFixed(0)}ms | rtf ${realtimeFactor.toFixed(2)}x`,
  ].join("\n");
}

function updateLiveStatsDisplay() {
  elements.sttLiveStats.textContent = formatLiveStats(runtimeState.stt.microphone.liveSession);
}

function updateMicTimer() {
  if (sttOperationState.status !== "recording" && sttOperationState.status !== "live") {
    return;
  }

  const seconds = (performance.now() - micState.recordingStartedAt) / 1000;
  setMicStatus(sttOperationState.status === "live" ? `Live STT ${seconds.toFixed(1)}s` : `Recording ${seconds.toFixed(1)}s`);
}

function clearMicRecording() {
  micState.blob = null;
  micState.chunks = [];
  runtimeState.stt.microphone.blobBytes = 0;
  runtimeState.stt.microphone.recordedSeconds = 0;
}

function resetLiveSttBuffer() {
  micState.liveDecodeInFlight = false;
  micState.liveDecodePromise = null;
  micState.liveSampleCount = 0;
  micState.liveSamples = [];
  micState.liveSequence = 0;
  runtimeState.stt.microphone.liveBufferedSeconds = 0;
  runtimeState.stt.microphone.livePartialText = "";
  runtimeState.stt.microphone.liveDecodes = 0;
  updateLiveStatsDisplay();
}

function appendLiveSamples(samples) {
  micState.liveSamples.push(samples);
  micState.liveSampleCount += samples.length;
  const session = micState.liveSession;

  if (session) {
    session.audioProcessEvents += 1;
    session.capturedOutputSamples += samples.length;
    session.capturedOutputSeconds = session.capturedOutputSamples / LIVE_STT_SAMPLE_RATE;
  }

  const maxSamples = LIVE_STT_MAX_SECONDS * LIVE_STT_SAMPLE_RATE;
  while (micState.liveSampleCount > maxSamples && micState.liveSamples.length > 1) {
    const removed = micState.liveSamples.shift();
    micState.liveSampleCount -= removed.length;
    if (session) {
      session.trimmedSamples += removed.length;
      session.trimmedSeconds = session.trimmedSamples / LIVE_STT_SAMPLE_RATE;
    }
  }

  runtimeState.stt.microphone.liveBufferedSeconds = micState.liveSampleCount / LIVE_STT_SAMPLE_RATE;
  if (session) {
    session.currentBufferSeconds = runtimeState.stt.microphone.liveBufferedSeconds;
    session.durationMs = performance.now() - session.startedAtMs;
  }
}

function getLiveWindowSamples() {
  const windowSamples = Math.min(micState.liveSampleCount, LIVE_STT_WINDOW_SECONDS * LIVE_STT_SAMPLE_RATE);
  const output = new Float32Array(windowSamples);
  let writeIndex = windowSamples;

  for (let i = micState.liveSamples.length - 1; i >= 0 && writeIndex > 0; i -= 1) {
    const chunk = micState.liveSamples[i];
    const copyLength = Math.min(chunk.length, writeIndex);
    writeIndex -= copyLength;
    output.set(chunk.subarray(chunk.length - copyLength), writeIndex);
  }

  return output;
}

function disconnectLiveAudioGraph() {
  if (micState.processor) {
    micState.processor.onaudioprocess = null;
    micState.processor.disconnect();
  }
  if (micState.liveSource) {
    micState.liveSource.disconnect();
  }
  if (micState.liveSink) {
    micState.liveSink.disconnect();
  }

  micState.processor = null;
  micState.liveSource = null;
  micState.liveSink = null;
}

async function runLiveSttDecode(force = false) {
  const session = micState.liveSession;
  if (session) {
    session.decodeAttempts += 1;
    session.durationMs = performance.now() - session.startedAtMs;
  }

  if (sttOperationState.status !== "live") {
    return { ok: false, reason: "live-decode-skipped" };
  }

  if (micState.liveDecodeInFlight) {
    if (session) {
      session.skippedBusy += 1;
      updateLiveStatsDisplay();
    }
    return { ok: false, reason: "live-decode-busy" };
  }

  const audioSeconds = micState.liveSampleCount / LIVE_STT_SAMPLE_RATE;
  if (!force && audioSeconds < LIVE_STT_MIN_SECONDS) {
    if (session) {
      session.skippedShort += 1;
      updateLiveStatsDisplay();
    }
    return { ok: false, reason: "not-enough-audio" };
  }

  const samples = getLiveWindowSamples();
  if (!samples.length) {
    if (session) {
      session.skippedEmpty += 1;
      updateLiveStatsDisplay();
    }
    return { ok: false, reason: "empty-live-buffer" };
  }

  micState.liveDecodeInFlight = true;
  const sequence = ++micState.liveSequence;
  const startedAt = performance.now();
  runtimeState.stt.microphone.liveInFlight = true;

  micState.liveDecodePromise = (async () => {
    const result = await callSttWorker(
      "transcribeStream",
      {
        audioSeconds: samples.length / LIVE_STT_SAMPLE_RATE,
        maxNewTokens: 96,
        sequence,
        samples: samples.buffer,
      },
      [samples.buffer],
    );

    if (sttOperationState.status !== "live") {
      return { ok: false, reason: "live-stopped" };
    }

    const text = (result.text ?? "").trim();
    const decodeWallMs = performance.now() - startedAt;
    const workerTranscribeMs = result.transcribeMs ?? null;
    runtimeState.stt.timings.transcribeMs = decodeWallMs;
    runtimeState.stt.timings.workerTranscribeMs = result.transcribeMs ?? null;
    runtimeState.stt.transcript = {
      chunks: result.chunks?.length ?? 0,
      text,
      textLength: text.length,
    };
    runtimeState.stt.microphone.livePartialText = text;
    runtimeState.stt.microphone.liveDecodes = sequence;
    if (session) {
      const decodeAudioSeconds = samples.length / LIVE_STT_SAMPLE_RATE;
      const decodeMetric = {
        audioSeconds: decodeAudioSeconds,
        bufferSecondsAtDecode: micState.liveSampleCount / LIVE_STT_SAMPLE_RATE,
        completedAtMs: performance.now() - session.startedAtMs,
        sequence,
        streamedTextLength: result.streamedText?.length ?? 0,
        textLength: text.length,
        tokenCount: result.tokenCount ?? 0,
        wallMs: decodeWallMs,
        workerMs: workerTranscribeMs,
      };
      session.completedDecodes += 1;
      session.decodedAudioSeconds += decodeAudioSeconds;
      session.lastDecode = decodeMetric;
      session.lastStreamedTokens = result.tokenCount ?? 0;
      session.maxDecodeWallMs = Math.max(session.maxDecodeWallMs, decodeWallMs);
      session.totalDecodeWallMs += decodeWallMs;
      session.totalWorkerMs += workerTranscribeMs ?? 0;
      session.liveDecodeHistory.push(decodeMetric);
      session.liveDecodeHistory = session.liveDecodeHistory.slice(-20);
      session.durationMs = performance.now() - session.startedAtMs;
      session.realtimeFactor = session.decodedAudioSeconds > 0
        ? session.totalWorkerMs / 1000 / session.decodedAudioSeconds
        : 0;
      updateLiveStatsDisplay();
    }
    elements.transcript.value = text;
    elements.sttTranscribeTime.textContent = `${runtimeState.stt.timings.transcribeMs.toFixed(0)}ms`;
    elements.sttProgress.textContent = `Live partial ${sequence} (${(samples.length / LIVE_STT_SAMPLE_RATE).toFixed(1)}s window)`;
    setSttStatus("Live STT");

    return {
      ok: true,
      audioSeconds: samples.length / LIVE_STT_SAMPLE_RATE,
      sequence,
      text,
      textLength: text.length,
      transcribeMs: runtimeState.stt.timings.transcribeMs,
      workerTranscribeMs: runtimeState.stt.timings.workerTranscribeMs,
    };
  })();

  try {
    return await micState.liveDecodePromise;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (session) {
      session.failedDecodes += 1;
      session.lastError = reason;
      updateLiveStatsDisplay();
    }
    runtimeState.stt.lastError = reason;
    elements.sttProgress.textContent = reason;
    return { ok: false, reason };
  } finally {
    micState.liveDecodeInFlight = false;
    micState.liveDecodePromise = null;
    runtimeState.stt.microphone.liveInFlight = false;
  }
}

function createLiveSttSession({ modelId, dtype, modelKey, inputSampleRate }) {
  const now = new Date();
  return {
    audioProcessEvents: 0,
    captureInputSampleRate: inputSampleRate,
    captureOutputSampleRate: LIVE_STT_SAMPLE_RATE,
    capturedOutputSamples: 0,
    capturedOutputSeconds: 0,
    completedDecodes: 0,
    currentBufferSeconds: 0,
    decodedAudioSeconds: 0,
    decodeAttempts: 0,
    decodeIntervalMs: LIVE_STT_INTERVAL_MS,
    dtype,
    durationMs: 0,
    failedDecodes: 0,
    id: now.toISOString(),
    lastDecode: null,
    lastError: null,
    liveDecodeHistory: [],
    maxBufferSeconds: LIVE_STT_MAX_SECONDS,
    maxDecodeWallMs: 0,
    minDecodeSeconds: LIVE_STT_MIN_SECONDS,
    modelId,
    modelKey,
    processorBufferSize: LIVE_STT_PROCESSOR_BUFFER_SIZE,
    realtimeFactor: 0,
    skippedBusy: 0,
    skippedEmpty: 0,
    skippedShort: 0,
    startedAt: now.toISOString(),
    startedAtMs: performance.now(),
    lastStreamedTokens: 0,
    streamedTextEvents: 0,
    streamedTokenEvents: 0,
    streamedTokensTotal: 0,
    stoppedAt: null,
    totalDecodeWallMs: 0,
    totalWorkerMs: 0,
    trimmedSamples: 0,
    trimmedSeconds: 0,
    windowSeconds: LIVE_STT_WINDOW_SECONDS,
  };
}

async function enableMicrophone() {
  if (!isMicCaptureSupported()) {
    setMicStatus("Microphone capture is not supported in this browser.");
    return { ok: false, reason: "mic-unsupported" };
  }

  if (micState.stream) {
    setMicStatus("Microphone enabled");
    syncControls();
    return { ok: true, cached: true };
  }

  try {
    micState.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
      },
    });
    micState.mimeType = selectRecordingMimeType();
    runtimeState.stt.microphone.enabled = true;
    runtimeState.stt.microphone.mimeType = micState.mimeType || "browser-default";
    setMicStatus("Microphone enabled");
    syncControls();
    return { ok: true, mimeType: runtimeState.stt.microphone.mimeType };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    runtimeState.stt.lastError = reason;
    setMicStatus(`Microphone failed: ${reason}`);
    syncControls();
    return { ok: false, reason };
  }
}

async function startMicRecording() {
  if (!isMicRecordingSupported()) {
    setMicStatus("Microphone recording is not supported in this browser.");
    return { ok: false, reason: "mic-recording-unsupported" };
  }

  const enabled = await enableMicrophone();
  if (!enabled.ok) {
    return enabled;
  }

  if (sttOperationState.status !== "idle") {
    return { ok: false, reason: `busy:${sttOperationState.status}` };
  }

  clearMicRecording();
  sttOperationState.status = "recording";
  runtimeState.stt.microphone.recording = true;
  micState.recordingStartedAt = performance.now();

  try {
    const options = micState.mimeType ? { mimeType: micState.mimeType } : undefined;
    micState.recorder = new MediaRecorder(micState.stream, options);
    micState.recorder.addEventListener("dataavailable", (event) => {
      if (event.data.size > 0) {
        micState.chunks.push(event.data);
      }
    });
    micState.recorder.addEventListener("stop", () => {
      const type = micState.mimeType || micState.chunks[0]?.type || "audio/webm";
      micState.blob = new Blob(micState.chunks, { type });
      const recordedSeconds = (performance.now() - micState.recordingStartedAt) / 1000;
      runtimeState.stt.microphone.recording = false;
      runtimeState.stt.microphone.blobBytes = micState.blob.size;
      runtimeState.stt.microphone.recordedSeconds = recordedSeconds;
      sttOperationState.status = "idle";
      sttOperationState.promise = null;
      window.clearInterval(micState.timer);
      micState.timer = null;
      setSttStatus(sttModelState.status === "ready" ? "Ready" : "Idle");
      setMicStatus(`Recorded ${recordedSeconds.toFixed(1)}s`);
      syncControls();
    }, { once: true });
    micState.recorder.start(1000);
    setSttStatus("Recording");
    setMicStatus("Recording 0.0s");
    micState.timer = window.setInterval(updateMicTimer, 250);
    syncControls();
    return { ok: true };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    sttOperationState.status = "idle";
    runtimeState.stt.microphone.recording = false;
    runtimeState.stt.lastError = reason;
    setMicStatus(`Recording failed: ${reason}`);
    syncControls();
    return { ok: false, reason };
  }
}

function stopMicRecording() {
  if (sttOperationState.status !== "recording" || !micState.recorder) {
    return { ok: false, reason: "not-recording" };
  }

  if (micState.recorder.state !== "inactive") {
    micState.recorder.stop();
  }
  setSttStatus("Preparing recording");
  setMicStatus("Preparing recording...");
  syncControls();
  return { ok: true };
}

function toggleMicRecording() {
  return sttOperationState.status === "recording" ? stopMicRecording() : startMicRecording();
}

async function startLiveStt(overrides = {}) {
  if (sttOperationState.status !== "idle") {
    return { ok: false, reason: `busy:${sttOperationState.status}` };
  }

  const enabled = await enableMicrophone();
  if (!enabled.ok) {
    return enabled;
  }

  sttOperationState.status = "live";
  runtimeState.stt.microphone.live = true;
  runtimeState.stt.microphone.liveInFlight = false;
  micState.liveSession = null;
  runtimeState.stt.microphone.liveSession = null;
  resetLiveSttBuffer();
  syncControls();

  const loadResult = await loadSttModel(overrides, { allowDuringOperation: true });
  if (!loadResult.ok) {
    sttOperationState.status = "idle";
    runtimeState.stt.microphone.live = false;
    syncControls();
    return loadResult;
  }

  try {
    const context = await prepareAudioPlayback();
    micState.liveSession = createLiveSttSession({
      dtype: elements.sttDtype.value,
      inputSampleRate: context.sampleRate,
      modelId: elements.sttModel.value,
      modelKey: sttModelState.key,
    });
    runtimeState.stt.microphone.liveSession = micState.liveSession;
    updateLiveStatsDisplay();
    const source = context.createMediaStreamSource(micState.stream);
    const processor = context.createScriptProcessor(LIVE_STT_PROCESSOR_BUFFER_SIZE, 1, 1);
    const sink = context.createGain();

    sink.gain.value = 0;
    processor.onaudioprocess = (event) => {
      if (sttOperationState.status !== "live") {
        return;
      }

      const mono = mixToMono(event.inputBuffer);
      const samples = resampleLinear(mono, context.sampleRate, LIVE_STT_SAMPLE_RATE);
      appendLiveSamples(samples);
    };

    source.connect(processor);
    processor.connect(sink);
    sink.connect(context.destination);

    micState.liveSource = source;
    micState.processor = processor;
    micState.liveSink = sink;
    micState.recordingStartedAt = performance.now();
    micState.liveTimer = window.setInterval(() => {
      runLiveSttDecode();
    }, LIVE_STT_INTERVAL_MS);
    micState.timer = window.setInterval(updateMicTimer, 250);
    elements.transcript.value = "";
    elements.sttProgress.textContent = "Listening for live speech...";
    setSttStatus("Live STT");
    setMicStatus("Live STT 0.0s");
    syncControls();
    return { ok: true, loadedKey: sttModelState.key };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    stopLiveStt();
    runtimeState.stt.lastError = reason;
    setMicStatus(`Live STT failed: ${reason}`);
    return { ok: false, reason };
  }
}

async function stopLiveStt() {
  if (sttOperationState.status !== "live") {
    return { ok: false, reason: "not-live" };
  }

  window.clearInterval(micState.liveTimer);
  window.clearInterval(micState.timer);
  micState.liveTimer = null;
  micState.timer = null;
  disconnectLiveAudioGraph();
  if (micState.liveDecodePromise) {
    await micState.liveDecodePromise.catch(() => null);
  } else {
    await runLiveSttDecode(true);
  }
  sttOperationState.status = "idle";
  sttOperationState.promise = null;
  runtimeState.stt.microphone.live = false;
  runtimeState.stt.microphone.liveInFlight = false;
  if (micState.liveSession) {
    micState.liveSession.durationMs = performance.now() - micState.liveSession.startedAtMs;
    micState.liveSession.stoppedAt = new Date().toISOString();
    micState.liveSession.currentBufferSeconds = runtimeState.stt.microphone.liveBufferedSeconds;
    micState.liveSession.realtimeFactor = micState.liveSession.decodedAudioSeconds > 0
      ? micState.liveSession.totalWorkerMs / 1000 / micState.liveSession.decodedAudioSeconds
      : 0;
    runtimeState.stt.microphone.liveSession = micState.liveSession;
    updateLiveStatsDisplay();
  }
  setSttStatus(sttModelState.status === "ready" ? "Ready" : "Idle");
  setMicStatus("Live STT stopped");
  syncControls();
  return {
    ok: true,
    bufferedSeconds: runtimeState.stt.microphone.liveBufferedSeconds,
    decodes: runtimeState.stt.microphone.liveDecodes,
    session: runtimeState.stt.microphone.liveSession,
    text: runtimeState.stt.microphone.livePartialText,
  };
}

function toggleLiveStt() {
  return sttOperationState.status === "live" ? stopLiveStt() : startLiveStt();
}

function formatMs(start) {
  const elapsed = performance.now() - start;
  return elapsed > 1000 ? `${(elapsed / 1000).toFixed(2)}s` : `${Math.round(elapsed)}ms`;
}

function resetAudio() {
  if (audioUrl) {
    URL.revokeObjectURL(audioUrl);
  }

  audioUrl = "";
  elements.audio.removeAttribute("src");
  elements.download.removeAttribute("href");
  elements.download.classList.add("disabled");
  elements.download.setAttribute("aria-disabled", "true");
  runtimeState.audio = {
    bytes: 0,
    sampleRate: null,
    urlReady: false,
  };
  runtimeState.stream = {
    chunks: 0,
    queuedSeconds: 0,
    playing: false,
    textParts: [],
  };
  streamBuffers = [];
  nextChunkStartTime = 0;
  streamStartTime = 0;
}

function getAudioContext() {
  const AudioContextConstructor = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextConstructor) {
    throw new Error("This browser does not expose AudioContext.");
  }

  if (!audioContext) {
    audioContext = new AudioContextConstructor();
  }

  return audioContext;
}

async function prepareAudioPlayback() {
  const context = getAudioContext();
  if (context.state === "suspended") {
    await Promise.race([
      context.resume(),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error("AudioContext needs a user gesture to start playback.")), 1500);
      }),
    ]);
  }
  return context;
}

function encodeWav(chunks, sampleRate) {
  const sampleCount = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const dataBytes = sampleCount * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  let offset = 0;

  const writeString = (value) => {
    for (let i = 0; i < value.length; i += 1) {
      view.setUint8(offset + i, value.charCodeAt(i));
    }
    offset += value.length;
  };

  writeString("RIFF");
  view.setUint32(offset, 36 + dataBytes, true);
  offset += 4;
  writeString("WAVE");
  writeString("fmt ");
  view.setUint32(offset, 16, true);
  offset += 4;
  view.setUint16(offset, 1, true);
  offset += 2;
  view.setUint16(offset, 1, true);
  offset += 2;
  view.setUint32(offset, sampleRate, true);
  offset += 4;
  view.setUint32(offset, sampleRate * 2, true);
  offset += 4;
  view.setUint16(offset, 2, true);
  offset += 2;
  view.setUint16(offset, 16, true);
  offset += 2;
  writeString("data");
  view.setUint32(offset, dataBytes, true);
  offset += 4;

  for (const chunk of chunks) {
    for (const sample of chunk) {
      const clamped = Math.max(-1, Math.min(1, sample));
      view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
      offset += 2;
    }
  }

  return buffer;
}

function publishStreamDownload(sampleRate) {
  if (!streamBuffers.length) {
    return;
  }

  if (audioUrl) {
    URL.revokeObjectURL(audioUrl);
  }

  const wav = encodeWav(streamBuffers, sampleRate);
  const blob = new Blob([wav], { type: "audio/wav" });
  audioUrl = URL.createObjectURL(blob);
  elements.audio.src = audioUrl;
  elements.download.href = audioUrl;
  elements.download.classList.remove("disabled");
  elements.download.setAttribute("aria-disabled", "false");
  runtimeState.audio = {
    bytes: blob.size,
    sampleRate,
    urlReady: true,
  };
}

function scheduleStreamChunk(payload) {
  const samples = new Float32Array(payload.samples);
  streamBuffers.push(samples);
  runtimeState.stream.chunks = payload.chunkIndex;
  runtimeState.stream.textParts.push(payload.text);
  runtimeState.audio.sampleRate = payload.sampleRate;

  if (streamPlaybackEnabled) {
    const context = getAudioContext();
    const buffer = context.createBuffer(1, samples.length, payload.sampleRate);
    buffer.copyToChannel(samples, 0);

    const now = context.currentTime;
    if (!nextChunkStartTime || nextChunkStartTime < now + 0.08) {
      nextChunkStartTime = now + 0.12;
    }

    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    source.start(nextChunkStartTime);

    runtimeState.stream.playing = true;
    runtimeState.stream.queuedSeconds = Math.max(0, nextChunkStartTime + buffer.duration - now);
    nextChunkStartTime += buffer.duration;
  } else {
    runtimeState.stream.playing = false;
    runtimeState.stream.queuedSeconds = streamBuffers.reduce(
      (total, chunk) => total + chunk.length / payload.sampleRate,
      0,
    );
  }

  if (payload.chunkIndex === 1) {
    runtimeState.timings.firstAudioMs = performance.now() - streamStartTime;
    elements.firstAudioTime.textContent = `${runtimeState.timings.firstAudioMs.toFixed(0)}ms`;
    elements.progress.textContent = streamPlaybackEnabled
      ? `Playing chunk 1: ${payload.text}`
      : `Buffered chunk 1: ${payload.text}`;
  } else {
    elements.progress.textContent = streamPlaybackEnabled
      ? `Queued ${payload.chunkIndex} chunks`
      : `Buffered ${payload.chunkIndex} chunks`;
  }
}

function populateVoices(voices = null) {
  const entries = voices
    ? Object.entries(voices).map(([id, voice]) => [
        id,
        `${voice.language}, ${voice.gender}, grade ${voice.overallGrade}`,
      ])
    : fallbackVoices;

  const selected = elements.voice.value || "af_heart";
  const options = entries.map(([id, label]) => {
    const option = document.createElement("option");
    option.value = id;
    option.textContent = `${id} - ${label}`;
    return option;
  });

  elements.voice.replaceChildren(...options);
  elements.voice.value = entries.some(([id]) => id === selected) ? selected : "af_heart";
}

function languageForVoice(voice) {
  return voice?.startsWith("b") ? "en" : "en-us";
}

function withTimeout(promise, timeoutMs, label) {
  let timeoutId = null;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms.`)), timeoutMs);
  });

  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timeoutId);
  });
}

async function callWorkerWithTimeout(type, payload, timeoutMs, label) {
  try {
    return await withTimeout(callTtsWorker(type, payload), timeoutMs, label);
  } catch (error) {
    resetTtsWorker();
    loadedKey = "";
    modelState.status = "idle";
    modelState.key = "";
    modelState.promise = null;
    runtimeState.loadedKey = "";
    throw error;
  }
}

async function profilePhonemization(overrides = {}) {
  const text = (typeof overrides.text === "string" ? overrides.text : elements.prompt.value).trim();
  const voice = overrides.voice || elements.voice.value;
  const language = languageForVoice(voice);
  const timeoutMs = Number(overrides.timeoutMs || 10000);

  if (!text) {
    return { ok: false, reason: "empty-text" };
  }

  runtimeState.phonemizer.status = "phonemizing";
  runtimeState.phonemizer.lastError = null;
  syncControls();

  try {
    const result = await withTimeout(
      callPhonemizerWorker("phonemize", { language, text }),
      timeoutMs,
      "Phonemization",
    );
    runtimeState.phonemizer.status = "ready";
    runtimeState.phonemizer.timings.phonemizeMs = result.phonemizeMs;
    runtimeState.phonemizer.lastResult = {
      language: result.language,
      phonemes: result.phonemes,
      phonemeLength: result.phonemes.length,
    };
    return {
      ok: true,
      language: result.language,
      phonemes: result.phonemes,
      phonemeLength: result.phonemes.length,
      phonemizeMs: result.phonemizeMs,
    };
  } catch (error) {
    runtimeState.phonemizer.status = "error";
    runtimeState.phonemizer.lastError = error instanceof Error ? error.message : String(error);
    resetPhonemizerWorker();
    return { ok: false, reason: runtimeState.phonemizer.lastError };
  } finally {
    syncControls();
  }
}

async function getSynthesisInput(text, voice, mode, timeoutMs = 10000) {
  if (mode !== "phonemized") {
    return { mode: "direct", text };
  }

  const result = await profilePhonemization({ text, voice, timeoutMs });
  if (!result.ok) {
    return result;
  }

  return {
    mode: "phonemes",
    phonemes: result.phonemes,
    phonemizeMs: result.phonemizeMs,
  };
}

function mixToMono(audioBuffer) {
  const output = new Float32Array(audioBuffer.length);

  for (let channel = 0; channel < audioBuffer.numberOfChannels; channel += 1) {
    const data = audioBuffer.getChannelData(channel);
    for (let i = 0; i < data.length; i += 1) {
      output[i] += data[i] / audioBuffer.numberOfChannels;
    }
  }

  return output;
}

function resampleLinear(input, inputRate, outputRate) {
  if (inputRate === outputRate) {
    return input.slice();
  }

  const ratio = inputRate / outputRate;
  const outputLength = Math.max(1, Math.round(input.length / ratio));
  const output = new Float32Array(outputLength);

  for (let i = 0; i < outputLength; i += 1) {
    const position = i * ratio;
    const index = Math.floor(position);
    const fraction = position - index;
    const nextIndex = Math.min(index + 1, input.length - 1);
    output[i] = input[index] * (1 - fraction) + input[nextIndex] * fraction;
  }

  return output;
}

async function decodeAudioBlob(blob, sourceName) {
  const startedAt = performance.now();
  const context = getAudioContext();
  const arrayBuffer = await blob.arrayBuffer();
  const decoded = await context.decodeAudioData(arrayBuffer.slice(0));
  const mono = mixToMono(decoded);
  const samples = resampleLinear(mono, decoded.sampleRate, 16000);
  const decodeMs = performance.now() - startedAt;
  const audioSeconds = samples.length / 16000;

  runtimeState.stt.audio = {
    seconds: audioSeconds,
    samples: samples.length,
    sourceName,
  };
  runtimeState.stt.timings.decodeMs = decodeMs;
  elements.sttDecodeTime.textContent = `${decodeMs.toFixed(0)}ms`;
  elements.sttAudioLength.textContent = `${audioSeconds.toFixed(2)}s`;

  return {
    ok: true,
    audioSeconds,
    decodeMs,
    fileName: sourceName,
    samples,
  };
}

async function decodeSelectedAudioFile(overrides = {}) {
  if (overrides.source === "mic") {
    if (!micState.blob) {
      return { ok: false, reason: "no-mic-recording" };
    }

    return decodeAudioBlob(micState.blob, "microphone-recording");
  }

  if (overrides.source === "tts-audio") {
    if (!audioUrl) {
      return { ok: false, reason: "no-tts-audio" };
    }

    const response = await fetch(audioUrl);
    const blob = await response.blob();
    return decodeAudioBlob(blob, "generated-tts.wav");
  }

  const file = elements.sttFile.files?.[0];
  if (!file) {
    return { ok: false, reason: "no-audio-file" };
  }

  return decodeAudioBlob(file, file.name);
}

async function loadSttModel(overrides = {}, options = {}) {
  if (!options.allowDuringOperation && sttOperationState.status !== "idle") {
    return { ok: false, reason: `busy:${sttOperationState.status}` };
  }

  if (typeof overrides.modelId === "string") {
    elements.sttModel.value = overrides.modelId;
  }
  if (typeof overrides.dtype === "string") {
    elements.sttDtype.value = overrides.dtype;
  }

  const modelId = elements.sttModel.value;
  const dtype = elements.sttDtype.value;
  const key = selectedSttModelKey(modelId, dtype);

  if (sttModelState.status === "ready" && sttModelState.key !== key) {
    markSttModelIdle();
  }

  if (sttModelState.status === "ready" && sttModelState.key === key) {
    setSttStatus("Ready");
    elements.sttProgress.textContent = "STT model already loaded";
    return { ok: true, loadedKey: key, cached: true };
  }

  if (sttModelState.status === "loading") {
    if (sttModelState.key === key && sttModelState.promise) {
      return sttModelState.promise;
    }

    return { ok: false, reason: `model-loading:${sttModelState.key}` };
  }

  sttModelState.status = "loading";
  sttModelState.key = key;
  syncControls();

  sttModelState.promise = (async () => {
    runtimeState.stt.lastError = null;
    runtimeState.stt.transcript = {
      chunks: 0,
      text: "",
      textLength: 0,
    };
    elements.transcript.value = "";
    elements.sttProgress.textContent = "Downloading STT model assets on first load...";
    setSttStatus("Loading");
    const startedAt = performance.now();

    try {
      const result = await callSttWorker("load", { dtype, modelId });

      sttModelState.status = "ready";
      sttModelState.key = key;
      runtimeState.stt.timings.loadMs = performance.now() - startedAt;
      runtimeState.stt.timings.workerLoadMs = result.loadMs ?? null;
      elements.sttLoadTime.textContent = formatMs(startedAt);
      elements.sttProgress.textContent = "STT model ready";
      setSttStatus("Ready");
      return {
        ok: true,
        loadedKey: key,
        loadMs: runtimeState.stt.timings.loadMs,
        workerLoadMs: runtimeState.stt.timings.workerLoadMs,
      };
    } catch (error) {
      sttModelState.status = "error";
      sttModelState.key = "";
      runtimeState.stt.lastError = error instanceof Error ? error.message : String(error);
      elements.sttProgress.textContent = runtimeState.stt.lastError;
      setSttStatus("Load failed");
      resetSttWorker();
      return { ok: false, reason: runtimeState.stt.lastError };
    } finally {
      sttModelState.promise = null;
      syncControls();
    }
  })();

  return sttModelState.promise;
}

async function transcribeSelectedFile(overrides = {}) {
  return runSttExclusive("transcribing", async () => {
    if (
      (overrides.modelId || overrides.dtype) &&
      selectedSttModelKey(overrides.modelId || elements.sttModel.value, overrides.dtype || elements.sttDtype.value) !==
        sttModelState.key
    ) {
      markSttModelIdle();
    }

    const loadResult = await loadSttModel(overrides, { allowDuringOperation: true });
    if (!loadResult.ok) {
      return loadResult;
    }

    const decoded = await decodeSelectedAudioFile(overrides).catch((error) => ({
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    }));
    if (!decoded.ok) {
      runtimeState.stt.lastError = decoded.reason;
      elements.sttProgress.textContent = decoded.reason === "no-audio-file"
        ? "Choose an audio file to transcribe."
        : decoded.reason === "no-mic-recording"
          ? "Record microphone audio before transcribing."
        : decoded.reason;
      return { ok: false, reason: decoded.reason };
    }

    runtimeState.stt.lastError = null;
    setSttStatus("Transcribing");
    elements.sttProgress.textContent = "Transcribing audio...";
    const startedAt = performance.now();
    const chunkLength = Number(overrides.chunkLength ?? elements.sttChunkLength.value);

    try {
      const result = await callSttWorker(
        "transcribe",
        {
          audioSeconds: decoded.audioSeconds,
          chunkLength,
          samples: decoded.samples.buffer,
        },
        [decoded.samples.buffer],
      );

      runtimeState.stt.timings.transcribeMs = performance.now() - startedAt;
      runtimeState.stt.timings.workerTranscribeMs = result.transcribeMs ?? null;
      runtimeState.stt.transcript = {
        chunks: result.chunks?.length ?? 0,
        text: result.text,
        textLength: result.text.length,
      };
      elements.transcript.value = result.text.trim();
      elements.sttTranscribeTime.textContent = `${runtimeState.stt.timings.transcribeMs.toFixed(0)}ms`;
      elements.sttProgress.textContent = `Transcribed ${decoded.fileName}`;
      setSttStatus("Ready");

      return {
        ok: true,
        audioSeconds: decoded.audioSeconds,
        chunks: runtimeState.stt.transcript.chunks,
        decodeMs: decoded.decodeMs,
        text: result.text,
        textLength: result.text.length,
        transcribeMs: runtimeState.stt.timings.transcribeMs,
        workerTranscribeMs: runtimeState.stt.timings.workerTranscribeMs,
      };
    } catch (error) {
      runtimeState.stt.lastError = error instanceof Error ? error.message : String(error);
      elements.sttProgress.textContent = runtimeState.stt.lastError;
      setSttStatus("Transcribe failed");
      return { ok: false, reason: runtimeState.stt.lastError };
    }
  });
}

function transcribeMicRecording(overrides = {}) {
  return transcribeSelectedFile({ ...overrides, source: "mic" });
}

async function loadModel(dtypeOverride = null, options = {}) {
  if (!options.allowDuringOperation && operationState.status !== "idle") {
    return { ok: false, reason: `busy:${operationState.status}` };
  }

  if (dtypeOverride) {
    elements.dtype.value = dtypeOverride;
  }

  const dtype = elements.dtype.value;
  const key = selectedModelKey(dtype);

  if (modelState.status === "ready" && modelState.key !== key) {
    markModelIdle();
  }

  if (modelState.status === "ready" && modelState.key === key) {
    setStatus("Model already loaded");
    return { ok: true, loadedKey: key, cached: true };
  }

  if (modelState.status === "loading") {
    if (modelState.key === key && modelState.promise) {
      return modelState.promise;
    }

    return {
      ok: false,
      reason: `model-loading:${modelState.key}`,
    };
  }

  modelState.status = "loading";
  modelState.key = key;
  syncControls();

  modelState.promise = (async () => {
    resetAudio();
    elements.progress.textContent = "Downloading model assets on first load...";
    setStatus("Loading");
    runtimeState.lastError = null;
    const startedAt = performance.now();

    try {
      const result = await callTtsWorker("load", {
        dtype,
      });

      loadedKey = key;
      modelState.status = "ready";
      modelState.key = key;
      runtimeState.loadedKey = key;
      runtimeState.timings.loadMs = performance.now() - startedAt;
      runtimeState.timings.workerLoadMs = result.loadMs ?? null;
      populateVoices(result.voices);
      elements.loadTime.textContent = formatMs(startedAt);
      elements.progress.textContent = "Model ready";
      setStatus("Ready");
      return {
        ok: true,
        loadedKey: key,
        loadMs: runtimeState.timings.loadMs,
        workerLoadMs: runtimeState.timings.workerLoadMs,
      };
    } catch (error) {
      loadedKey = "";
      modelState.status = "error";
      runtimeState.lastError = error instanceof Error ? error.message : String(error);
      runtimeState.loadedKey = "";
      elements.progress.textContent = error instanceof Error ? error.message : String(error);
      setStatus("Load failed");
      resetTtsWorker();
      return { ok: false, reason: runtimeState.lastError };
    } finally {
      modelState.promise = null;
      syncControls();
    }
  })();

  return modelState.promise;
}

async function generateSpeech(overrides = {}) {
  return runExclusive("generating", async () => {
    if (overrides.dtype && selectedModelKey(overrides.dtype) !== modelState.key) {
      markModelIdle();
      elements.dtype.value = overrides.dtype;
    }

    const loadResult = await loadModel(null, { allowDuringOperation: true });
    if (!loadResult.ok) {
      return loadResult;
    }

    if (typeof overrides.text === "string") {
      elements.prompt.value = overrides.text;
    }
    if (typeof overrides.voice === "string") {
      elements.voice.value = overrides.voice;
    }
    if (typeof overrides.speed === "number") {
      elements.speed.value = String(overrides.speed);
      elements.speedValue.textContent = `${Number(elements.speed.value).toFixed(2)}x`;
    }
    if (typeof overrides.mode === "string") {
      elements.ttsMode.value = overrides.mode;
    }

    const text = elements.prompt.value.trim();
    if (!text) {
      elements.progress.textContent = "Enter text to synthesize.";
      return { ok: false, reason: "empty-text" };
    }

    resetAudio();
    setStatus("Generating");
    elements.progress.textContent = "Synthesizing audio...";
    runtimeState.lastError = null;
    const startedAt = performance.now();

    try {
      const synthesisInput = await getSynthesisInput(text, elements.voice.value, elements.ttsMode.value, overrides.timeoutMs);
      if (!synthesisInput.ok && synthesisInput.reason) {
        runtimeState.lastError = synthesisInput.reason;
        elements.progress.textContent = synthesisInput.reason;
        setStatus("Generate failed");
        return synthesisInput;
      }

      const result = await callWorkerWithTimeout("generate", {
        ...synthesisInput,
        voice: elements.voice.value,
        speed: Number(elements.speed.value),
      }, Number(overrides.synthesisTimeoutMs || 120000), "Synthesis");
      const blob = new Blob([result.wav], { type: "audio/wav" });

      audioUrl = URL.createObjectURL(blob);
      elements.audio.src = audioUrl;
      elements.download.href = audioUrl;
      elements.download.classList.remove("disabled");
      elements.download.setAttribute("aria-disabled", "false");
      runtimeState.timings.generateMs = performance.now() - startedAt;
      runtimeState.timings.workerGenerateMs = result.generateMs ?? null;
      runtimeState.timings.workerToWavMs = result.toWavMs ?? null;
      runtimeState.audio = {
        bytes: blob.size,
        sampleRate: result.samplingRate,
        urlReady: true,
      };
      elements.generateTime.textContent = formatMs(startedAt);
      elements.sampleRate.textContent = `${result.samplingRate.toLocaleString()} Hz`;
      elements.progress.textContent = `${(blob.size / 1024).toFixed(1)} KB WAV generated`;
      setStatus("Ready");
      return {
        ok: true,
        bytes: blob.size,
        mode: synthesisInput.mode,
        phonemizeMs: synthesisInput.phonemizeMs ?? null,
        sampleRate: result.samplingRate,
        generateMs: runtimeState.timings.generateMs,
        workerGenerateMs: runtimeState.timings.workerGenerateMs,
        workerToWavMs: runtimeState.timings.workerToWavMs,
      };
    } catch (error) {
      runtimeState.lastError = error instanceof Error ? error.message : String(error);
      elements.progress.textContent = runtimeState.lastError;
      setStatus("Generate failed");
      return { ok: false, reason: runtimeState.lastError };
    }
  });
}

async function streamSpeech(overrides = {}) {
  return runExclusive("streaming", async () => {
    if (overrides.dtype && selectedModelKey(overrides.dtype) !== modelState.key) {
      markModelIdle();
      elements.dtype.value = overrides.dtype;
    }

    const loadResult = await loadModel(null, { allowDuringOperation: true });
    if (!loadResult.ok) {
      return loadResult;
    }

    if (typeof overrides.text === "string") {
      elements.prompt.value = overrides.text;
    }
    if (typeof overrides.voice === "string") {
      elements.voice.value = overrides.voice;
    }
    if (typeof overrides.speed === "number") {
      elements.speed.value = String(overrides.speed);
      elements.speedValue.textContent = `${Number(elements.speed.value).toFixed(2)}x`;
    }
    if (typeof overrides.mode === "string") {
      elements.ttsMode.value = overrides.mode;
    }

    const text = elements.prompt.value.trim();
    if (!text) {
      elements.progress.textContent = "Enter text to synthesize.";
      return { ok: false, reason: "empty-text" };
    }

    streamPlaybackEnabled = overrides.play !== false;
    if (streamPlaybackEnabled) {
      try {
        await prepareAudioPlayback();
      } catch (error) {
        runtimeState.lastError = error instanceof Error ? error.message : String(error);
        elements.progress.textContent = runtimeState.lastError;
        return { ok: false, reason: runtimeState.lastError };
      }
    }

    resetAudio();
    setStatus("Streaming");
    runtimeState.lastError = null;
    elements.firstAudioTime.textContent = "-";
    elements.generateTime.textContent = "-";
    elements.progress.textContent = "Synthesizing first chunk...";
    streamStartTime = performance.now();

    try {
      const result = await callWorkerWithTimeout("stream", {
        text,
        mode: elements.ttsMode.value,
        phonemizeTimeoutMs: Number(overrides.timeoutMs || 10000),
        voice: elements.voice.value,
        speed: Number(elements.speed.value),
      }, Number(overrides.synthesisTimeoutMs || 120000), "Streaming synthesis");

      runtimeState.timings.streamMs = performance.now() - streamStartTime;
      runtimeState.timings.workerStreamMs = result.streamMs ?? null;
      runtimeState.stream.playing = false;
      publishStreamDownload(result.sampleRate);
      elements.generateTime.textContent = `${runtimeState.timings.streamMs.toFixed(0)}ms`;
      elements.sampleRate.textContent = `${result.sampleRate.toLocaleString()} Hz`;
      elements.progress.textContent = `Streamed ${result.chunkCount} chunks`;
      setStatus("Ready");

      return {
        ok: true,
        chunkCount: result.chunkCount,
        firstAudioMs: runtimeState.timings.firstAudioMs,
        mode: result.mode,
        sampleRate: result.sampleRate,
        streamMs: runtimeState.timings.streamMs,
        workerStreamMs: runtimeState.timings.workerStreamMs,
      };
    } catch (error) {
      runtimeState.lastError = error instanceof Error ? error.message : String(error);
      elements.progress.textContent = runtimeState.lastError;
      setStatus("Stream failed");
      return { ok: false, reason: runtimeState.lastError };
    }
  });
}

async function generateFromPhonemes(overrides = {}) {
  return runExclusive("generating", async () => {
    if (overrides.dtype && selectedModelKey(overrides.dtype) !== modelState.key) {
      markModelIdle();
      elements.dtype.value = overrides.dtype;
    }

    const loadResult = await loadModel(null, { allowDuringOperation: true });
    if (!loadResult.ok) {
      return loadResult;
    }

    resetAudio();
    setStatus("Generating");
    runtimeState.lastError = null;
    const startedAt = performance.now();

    try {
      const result = await callTtsWorker("generateFromPhonemes", {
        phonemes: overrides.phonemes || "həlˈoʊ wˈɜːld.",
        voice: overrides.voice || elements.voice.value,
        speed: Number(overrides.speed || elements.speed.value),
      });
      const blob = new Blob([result.wav], { type: "audio/wav" });

      audioUrl = URL.createObjectURL(blob);
      elements.audio.src = audioUrl;
      elements.download.href = audioUrl;
      elements.download.classList.remove("disabled");
      elements.download.setAttribute("aria-disabled", "false");
      runtimeState.timings.generateMs = performance.now() - startedAt;
      runtimeState.timings.workerGenerateMs = result.generateMs ?? null;
      runtimeState.timings.workerToWavMs = result.toWavMs ?? null;
      runtimeState.audio = {
        bytes: blob.size,
        sampleRate: result.samplingRate,
        urlReady: true,
      };
      elements.generateTime.textContent = formatMs(startedAt);
      elements.sampleRate.textContent = `${result.samplingRate.toLocaleString()} Hz`;
      elements.progress.textContent = `${(blob.size / 1024).toFixed(1)} KB WAV generated from phonemes`;
      setStatus("Ready");

      return {
        ok: true,
        bytes: blob.size,
        sampleRate: result.samplingRate,
        generateMs: runtimeState.timings.generateMs,
        workerGenerateMs: runtimeState.timings.workerGenerateMs,
        workerToWavMs: runtimeState.timings.workerToWavMs,
      };
    } catch (error) {
      runtimeState.lastError = error instanceof Error ? error.message : String(error);
      elements.progress.textContent = runtimeState.lastError;
      setStatus("Generate failed");
      return { ok: false, reason: runtimeState.lastError };
    }
  });
}

elements.load.addEventListener("click", () => loadModel());
elements.generate.addEventListener("click", () => generateSpeech());
elements.stream.addEventListener("click", () => streamSpeech());
elements.sttLoad.addEventListener("click", () => loadSttModel());
elements.sttMicEnable.addEventListener("click", () => enableMicrophone());
elements.sttMicLive.addEventListener("click", () => toggleLiveStt());
elements.sttMicRecord.addEventListener("click", () => toggleMicRecording());
elements.sttMicTranscribe.addEventListener("click", () => transcribeMicRecording());
elements.transcribe.addEventListener("click", () => transcribeSelectedFile());
elements.dtype.addEventListener("change", () => {
  markModelIdle();
  setStatus("Idle");
  elements.progress.textContent = "Reload the model after changing dtype.";
});
elements.sttModel.addEventListener("change", () => {
  markSttModelIdle();
  setSttStatus("Idle");
  elements.sttProgress.textContent = "Reload the STT model after changing models.";
});
elements.sttDtype.addEventListener("change", () => {
  markSttModelIdle();
  setSttStatus("Idle");
  elements.sttProgress.textContent = "Reload the STT model after changing dtype.";
});
elements.speed.addEventListener("input", () => {
  elements.speedValue.textContent = `${Number(elements.speed.value).toFixed(2)}x`;
});

function handleTtsWorkerEvent({ type, payload }) {
  if (type === "progress") {
    const progress = payload;
    runtimeState.lastProgress = progress;
    addDebugEvent(runtimeState, { kind: "progress", progress });
    if (progress.status === "progress") {
      const pct = progress.progress ? `${progress.progress.toFixed(1)}%` : "";
      elements.progress.textContent = `${progress.file ?? "model"} ${pct}`.trim();
    } else if (progress.status) {
      elements.progress.textContent = progress.file
        ? `${progress.status}: ${progress.file}`
        : progress.status;
    }
    return true;
  }

  if (type === "debug") {
    addDebugEvent(runtimeState, payload);
    return true;
  }

  if (type === "stream-chunk") {
    addDebugEvent(runtimeState, {
      kind: "stream-chunk-received",
      chunkIndex: payload.chunkIndex,
      sampleRate: payload.sampleRate,
      samples: payload.samples.byteLength / Float32Array.BYTES_PER_ELEMENT,
      text: payload.text,
    });
    scheduleStreamChunk(payload);
    return true;
  }

  return false;
}

function handleTtsWorkerCrash(error) {
  loadedKey = "";
  modelState.status = "error";
  modelState.key = "";
  modelState.promise = null;
  runtimeState.lastError = error.message;
  syncControls();
  setStatus("Worker failed");
  elements.progress.textContent = error.message;
}

function handleSttWorkerEvent({ type, payload }) {
  if (type === "progress") {
    const progress = payload;
    runtimeState.stt.lastProgress = progress;
    addDebugEvent(runtimeState, { domain: "stt", kind: "progress", progress });
    if (progress.status === "progress") {
      const pct = progress.progress ? `${progress.progress.toFixed(1)}%` : "";
      elements.sttProgress.textContent = `${progress.file ?? "model"} ${pct}`.trim();
    } else if (progress.status) {
      elements.sttProgress.textContent = progress.file
        ? `${progress.status}: ${progress.file}`
        : progress.status;
    }
    return true;
  }

  if (type === "debug") {
    addDebugEvent(runtimeState, payload);
    return true;
  }

  if (type === "stt-stream-text") {
    const session = micState.liveSession;
    if (session && payload.sequence === micState.liveSequence) {
      session.streamedTextEvents += 1;
      session.durationMs = performance.now() - session.startedAtMs;
      runtimeState.stt.microphone.livePartialText = payload.fullText;
      runtimeState.stt.transcript = {
        chunks: 0,
        text: payload.fullText,
        textLength: payload.fullText.length,
      };
      elements.transcript.value = payload.fullText;
      elements.sttProgress.textContent = `Streaming decoder tokens for live partial ${payload.sequence}`;
      updateLiveStatsDisplay();
    }
    addDebugEvent(runtimeState, { domain: "stt", kind: "stream-text", ...payload });
    return true;
  }

  if (type === "stt-stream-token") {
    const session = micState.liveSession;
    if (session && payload.sequence === micState.liveSequence) {
      session.streamedTokenEvents += 1;
      session.lastStreamedTokens = payload.tokenCount;
      session.streamedTokensTotal += payload.tokensAdded ?? 0;
      session.durationMs = performance.now() - session.startedAtMs;
      updateLiveStatsDisplay();
    }
    addDebugEvent(runtimeState, { domain: "stt", kind: "stream-token", sequence: payload.sequence, tokenCount: payload.tokenCount });
    return true;
  }

  if (type === "stt-stream-chunk" || type === "stt-stream-finalize") {
    addDebugEvent(runtimeState, { domain: "stt", kind: type, ...payload });
    return true;
  }

  return false;
}

function handleSttWorkerCrash(error) {
  sttModelState.status = "error";
  sttModelState.key = "";
  sttModelState.promise = null;
  runtimeState.stt.lastError = error.message;
  syncControls();
  setSttStatus("Worker failed");
  elements.sttProgress.textContent = error.message;
}

function handlePhonemizerWorkerEvent({ type, payload }) {
  if (type === "debug") {
    addDebugEvent(runtimeState, payload);
    return true;
  }

  return false;
}

function handlePhonemizerWorkerCrash(error) {
  runtimeState.phonemizer.status = "error";
  runtimeState.phonemizer.lastError = error.message;
}

function initializeWorkerClients() {
  ttsWorkerClient = createWorkerClient({
    createWorker: () => new Worker(new URL("./tts-worker.js", import.meta.url), { type: "module" }),
    name: "TTS",
    onErrorResult(error, data) {
      runtimeState.lastError = error.message;
      addDebugEvent(runtimeState, { kind: "error", error: error.message });
      if (data.id) {
        addDebugEvent(runtimeState, { kind: "result-error", requestId: data.id });
      }
    },
    onResult(_payload, data) {
      addDebugEvent(runtimeState, { kind: "result", requestId: data.id });
    },
    onWorkerError: handleTtsWorkerCrash,
    shouldHandleMessage: handleTtsWorkerEvent,
  });

  sttWorkerClient = createWorkerClient({
    createWorker: () => new Worker(new URL("./stt-worker.js", import.meta.url), { type: "module" }),
    name: "STT",
    onErrorResult(error, data) {
      runtimeState.stt.lastError = error.message;
      addDebugEvent(runtimeState, { domain: "stt", kind: "error", error: error.message });
      if (data.id) {
        addDebugEvent(runtimeState, { domain: "stt", kind: "result-error", requestId: data.id });
      }
    },
    onResult(_payload, data) {
      addDebugEvent(runtimeState, { domain: "stt", kind: "result", requestId: data.id });
    },
    onWorkerError: handleSttWorkerCrash,
    shouldHandleMessage: handleSttWorkerEvent,
  });

  phonemizerWorkerClient = createWorkerClient({
    createWorker: () => new Worker(new URL("./phonemizer-worker.js", import.meta.url), { type: "module" }),
    name: "Phonemizer",
    onErrorResult(error, data) {
      runtimeState.phonemizer.lastError = error.message;
      addDebugEvent(runtimeState, { domain: "phonemizer", kind: "error", error: error.message });
      if (data.id) {
        addDebugEvent(runtimeState, { domain: "phonemizer", kind: "result-error", requestId: data.id });
      }
    },
    onResult(_payload, data) {
      addDebugEvent(runtimeState, { domain: "phonemizer", kind: "result", requestId: data.id });
    },
    onWorkerError: handlePhonemizerWorkerCrash,
    shouldHandleMessage: handlePhonemizerWorkerEvent,
  });
}

initializeWorkerClients();
populateVoices();
installSafariMcpHooks({
  generateSpeech,
  generateFromPhonemes,
  getDtype: () => elements.dtype.value,
  getRuntimeState: () => runtimeState,
  getSpeed: () => Number(elements.speed.value),
  getSttChunkLength: () => Number(elements.sttChunkLength.value),
  getSttDtype: () => elements.sttDtype.value,
  getSttModel: () => elements.sttModel.value,
  getText: () => elements.prompt.value,
  getTtsMode: () => elements.ttsMode.value,
  getVoice: () => elements.voice.value,
  loadModel,
  loadSttModel,
  profilePhonemization,
  streamSpeech,
  startLiveStt,
  stopLiveStt,
  transcribeMicRecording,
  transcribeSelectedFile,
});
syncControls();
