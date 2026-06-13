const MAX_DEBUG_EVENTS = 80;

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function compactText(text) {
  if (!text) {
    return "";
  }

  return text.length > 180 ? `${text.slice(0, 180)}...` : text;
}

export function createSafariMcpState() {
  return {
    audio: {
      bytes: 0,
      sampleRate: null,
      urlReady: false,
    },
    busy: false,
    lastError: null,
    lastProgress: null,
    loadedKey: "",
    model: {
      status: "idle",
      key: "",
      operation: "idle",
    },
    status: "Idle",
    timings: {
      firstAudioMs: null,
      generateMs: null,
      loadMs: null,
      streamMs: null,
      workerGenerateMs: null,
      workerLoadMs: null,
      workerStreamMs: null,
      workerToWavMs: null,
    },
    stream: {
      chunks: 0,
      queuedSeconds: 0,
      playing: false,
      textParts: [],
    },
    phonemizer: {
      lastError: null,
      lastResult: {
        language: "",
        phonemes: "",
        phonemeLength: 0,
      },
      status: "idle",
      timings: {
        phonemizeMs: null,
      },
      workerEvents: [],
    },
    workerEvents: [],
      stt: {
        audio: {
          seconds: 0,
          samples: 0,
          sourceName: "",
        },
      busy: false,
      lastError: null,
      lastProgress: null,
      model: {
        status: "idle",
        key: "",
        operation: "idle",
        },
      microphone: {
        blobBytes: 0,
        enabled: false,
        live: false,
        liveBufferedSeconds: 0,
        liveDecodes: 0,
        liveInFlight: false,
        livePartialText: "",
        liveSession: null,
        mimeType: "",
        recordedSeconds: 0,
        recording: false,
        status: "Microphone disabled",
      },
      status: "Idle",
      timings: {
        decodeMs: null,
        loadMs: null,
        transcribeMs: null,
        workerLoadMs: null,
        workerTranscribeMs: null,
      },
      transcript: {
        chunks: 0,
        text: "",
        textLength: 0,
      },
      workerEvents: [],
    },
  };
}

export function addDebugEvent(state, event) {
  const events = event.domain === "stt"
    ? state.stt.workerEvents
    : event.domain === "phonemizer"
      ? state.phonemizer.workerEvents
      : state.workerEvents;
  events.push({
    at: new Date().toISOString(),
    ...event,
  });

  if (events.length > MAX_DEBUG_EVENTS) {
    events.splice(0, events.length - MAX_DEBUG_EVENTS);
  }
}

export function installSafariMcpHooks(deps) {
  if (typeof window === "undefined") {
    return;
  }

  const getState = () => {
    const text = deps.getText();
    const state = deps.getRuntimeState();

    return cloneJson({
      app: {
        route: window.location.pathname,
        href: window.location.href,
        userAgent: window.navigator.userAgent,
        crossOriginIsolated: window.crossOriginIsolated,
        hardwareConcurrency: window.navigator.hardwareConcurrency ?? null,
      },
      tts: {
        status: state.status,
        busy: state.busy,
        model: state.model,
        loadedKey: state.loadedKey,
        dtype: deps.getDtype(),
        voice: deps.getVoice(),
        mode: deps.getTtsMode?.() ?? "direct",
        speed: deps.getSpeed(),
        textLength: text.trim().length,
        textPreview: compactText(text.trim()),
        audio: state.audio,
        timings: state.timings,
        lastProgress: state.lastProgress,
        lastError: state.lastError,
        phonemizer: state.phonemizer,
      },
      stt: {
        status: state.stt.status,
        busy: state.stt.busy,
        model: state.stt.model,
        modelId: deps.getSttModel?.() ?? "",
        dtype: deps.getSttDtype?.() ?? "",
        chunkLength: deps.getSttChunkLength?.() ?? 0,
        audio: state.stt.audio,
        microphone: state.stt.microphone,
        timings: state.stt.timings,
        transcript: {
          chunks: state.stt.transcript.chunks,
          textLength: state.stt.transcript.textLength,
          textPreview: compactText(state.stt.transcript.text),
        },
        lastProgress: state.stt.lastProgress,
        lastError: state.stt.lastError,
      },
    });
  };

  window.__safariMcp = {
    name: "Browser TTS Test",
    version: "1.0.0",
    description: "Local Kokoro/Transformers.js TTS profiler and debugger.",
    getState,
    hooks: {
      inspectTtsState: {
        readOnly: true,
        description: "Return compact TTS state, selected model settings, timings, and browser runtime facts.",
        inputSchema: {
          type: "object",
          properties: {},
        },
        run() {
          return getState();
        },
      },
      validateSynthesisReady: {
        readOnly: true,
        description: "Check whether the current page state can synthesize audio.",
        inputSchema: {
          type: "object",
          properties: {},
        },
        run() {
          const state = deps.getRuntimeState();
          const textLength = deps.getText().trim().length;
          const reasons = [];

          if (state.busy) reasons.push("tts-busy");
          if (!state.loadedKey) reasons.push("model-not-loaded");
          if (!textLength) reasons.push("empty-text");

          return {
            ok: reasons.length === 0,
            reasons,
            textLength,
            loadedKey: state.loadedKey,
            status: state.status,
          };
        },
      },
      inspectWorkerEvents: {
        readOnly: true,
        description: "Return recent worker progress, phase, and timing events for profiling.",
        inputSchema: {
          type: "object",
          properties: {
            limit: {
              type: "number",
              minimum: 1,
              maximum: 80,
            },
          },
        },
        run(args = {}) {
          const limit = Math.min(Math.max(Number(args.limit ?? 30), 1), MAX_DEBUG_EVENTS);
          const events = deps.getRuntimeState().workerEvents.slice(-limit);
          return cloneJson({ ok: true, events });
        },
      },
      inspectPhonemizerEvents: {
        readOnly: true,
        description: "Return recent isolated phonemizer worker events.",
        inputSchema: {
          type: "object",
          properties: {
            limit: {
              type: "number",
              minimum: 1,
              maximum: 80,
            },
          },
        },
        run(args = {}) {
          const limit = Math.min(Math.max(Number(args.limit ?? 30), 1), MAX_DEBUG_EVENTS);
          const events = deps.getRuntimeState().phonemizer.workerEvents.slice(-limit);
          return cloneJson({ ok: true, events });
        },
      },
      profilePhonemization: {
        readOnly: false,
        description: "Run text through the isolated browser phonemizer worker and return timing/phoneme metadata.",
        inputSchema: {
          type: "object",
          properties: {
            text: { type: "string" },
            voice: { type: "string" },
            timeoutMs: {
              type: "number",
              minimum: 1000,
              maximum: 30000,
            },
          },
        },
        async run(args = {}) {
          return deps.profilePhonemization(args);
        },
      },
      inspectSttState: {
        readOnly: true,
        description: "Return compact STT state, selected model settings, timings, transcript, and browser runtime facts.",
        inputSchema: {
          type: "object",
          properties: {},
        },
        run() {
          return getState().stt;
        },
      },
      inspectSttWorkerEvents: {
        readOnly: true,
        description: "Return recent STT worker progress, phase, and timing events for profiling.",
        inputSchema: {
          type: "object",
          properties: {
            limit: {
              type: "number",
              minimum: 1,
              maximum: 80,
            },
          },
        },
        run(args = {}) {
          const limit = Math.min(Math.max(Number(args.limit ?? 30), 1), MAX_DEBUG_EVENTS);
          const events = deps.getRuntimeState().stt.workerEvents.slice(-limit);
          return cloneJson({ ok: true, events });
        },
      },
      loadModel: {
        readOnly: false,
        description: "Load the selected Kokoro model dtype through the app's worker path.",
        inputSchema: {
          type: "object",
          properties: {
            dtype: {
              type: "string",
              enum: ["q8", "q4", "fp32"],
            },
          },
        },
        async run(args = {}) {
          return deps.loadModel(args.dtype);
        },
      },
      profileSynthesis: {
        readOnly: false,
        description: "Run one synthesis through the app worker and return timing/audio metadata.",
        inputSchema: {
          type: "object",
          properties: {
            text: { type: "string" },
            voice: { type: "string" },
            speed: { type: "number", minimum: 0.7, maximum: 1.35 },
            mode: {
              type: "string",
              enum: ["direct", "phonemized"],
            },
            dtype: {
              type: "string",
              enum: ["q8", "q4", "fp32"],
            },
          },
        },
        async run(args = {}) {
          return deps.generateSpeech(args);
        },
      },
      streamSynthesis: {
        readOnly: false,
        description: "Run sentence-incremental synthesis and start playback when the first audio chunk arrives.",
        inputSchema: {
          type: "object",
          properties: {
            text: { type: "string" },
            voice: { type: "string" },
            speed: { type: "number", minimum: 0.7, maximum: 1.35 },
            play: { type: "boolean" },
            mode: {
              type: "string",
              enum: ["direct", "phonemized"],
            },
            dtype: {
              type: "string",
              enum: ["q8", "q4", "fp32"],
            },
          },
        },
        async run(args = {}) {
          return deps.streamSpeech(args);
        },
      },
      debugGenerateFromPhonemes: {
        readOnly: false,
        description: "Bypass text phonemization and run Kokoro from a supplied phoneme string.",
        inputSchema: {
          type: "object",
          properties: {
            phonemes: { type: "string" },
            voice: { type: "string" },
            speed: { type: "number", minimum: 0.7, maximum: 1.35 },
            dtype: {
              type: "string",
              enum: ["q8", "q4", "fp32"],
            },
          },
        },
        async run(args = {}) {
          return deps.generateFromPhonemes(args);
        },
      },
      loadSttModel: {
        readOnly: false,
        description: "Load the selected browser-local STT model through the app's worker path.",
        inputSchema: {
          type: "object",
          properties: {
            modelId: { type: "string" },
            dtype: {
              type: "string",
              enum: ["q4"],
            },
          },
        },
        async run(args = {}) {
          return deps.loadSttModel(args);
        },
      },
      profileTranscription: {
        readOnly: false,
        description: "Transcribe the selected audio file through the STT worker and return timing/transcript metadata.",
        inputSchema: {
          type: "object",
          properties: {
            modelId: { type: "string" },
            dtype: {
              type: "string",
              enum: ["q4"],
            },
            chunkLength: {
              type: "number",
              minimum: 0,
              maximum: 30,
            },
            source: {
              type: "string",
              enum: ["file", "tts-audio", "mic"],
            },
          },
        },
        async run(args = {}) {
          return deps.transcribeSelectedFile(args);
        },
      },
      transcribeMicRecording: {
        readOnly: false,
        description: "Transcribe the most recent microphone recording through the STT worker.",
        inputSchema: {
          type: "object",
          properties: {
            modelId: { type: "string" },
            dtype: {
              type: "string",
              enum: ["q4"],
            },
            chunkLength: {
              type: "number",
              minimum: 0,
              maximum: 30,
            },
          },
        },
        async run(args = {}) {
          return deps.transcribeMicRecording(args);
        },
      },
      startLiveStt: {
        readOnly: false,
        description: "Start live microphone STT using a rolling browser PCM buffer and repeated Whisper decodes.",
        inputSchema: {
          type: "object",
          properties: {
            modelId: { type: "string" },
            dtype: {
              type: "string",
              enum: ["q4"],
            },
          },
        },
        async run(args = {}) {
          return deps.startLiveStt(args);
        },
      },
      stopLiveStt: {
        readOnly: false,
        description: "Stop live microphone STT and return the latest partial transcript.",
        inputSchema: {
          type: "object",
          properties: {},
        },
        async run() {
          return deps.stopLiveStt();
        },
      },
    },
  };
}
