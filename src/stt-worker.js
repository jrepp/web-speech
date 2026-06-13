import { WhisperTextStreamer, pipeline } from "@huggingface/transformers";

let transcriber = null;
let loadedKey = "";
let activeLoadPromise = null;
let activeLoadKey = "";
let activeOperation = "";

function debug(id, payload) {
  self.postMessage({
    id,
    type: "debug",
    payload: {
      atMs: performance.now(),
      domain: "stt",
      ...payload,
    },
  });
}

function serializeError(error) {
  return error instanceof Error ? error.message : String(error);
}

function modelKey(modelId, dtype) {
  return `${modelId}:${dtype}`;
}

async function loadModel(id, { modelId, dtype }) {
  const key = modelKey(modelId, dtype);

  if (transcriber && loadedKey === key) {
    self.postMessage({
      id,
      type: "result",
      payload: { loadMs: 0, cached: true, loadedKey: key },
    });
    return;
  }

  if (activeLoadPromise) {
    if (activeLoadKey !== key) {
      throw new Error(`STT model load already in progress for ${activeLoadKey}.`);
    }

    await activeLoadPromise;
    self.postMessage({
      id,
      type: "result",
      payload: { loadMs: 0, cached: true, joinedInFlight: true, loadedKey: key },
    });
    return;
  }

  debug(id, { kind: "phase", phase: "load-start", modelId, dtype });
  const startedAt = performance.now();
  activeLoadKey = key;
  activeLoadPromise = pipeline("automatic-speech-recognition", modelId, {
    dtype,
    device: "wasm",
    progress_callback: (progress) => {
      self.postMessage({ id, type: "progress", payload: progress });
    },
  })
    .then((pipe) => {
      transcriber = pipe;
      loadedKey = key;
      return pipe;
    })
    .finally(() => {
      activeLoadPromise = null;
      activeLoadKey = "";
    });

  await activeLoadPromise;
  const loadMs = performance.now() - startedAt;
  debug(id, { kind: "phase", phase: "load-complete", modelId, dtype, loadMs });
  self.postMessage({ id, type: "result", payload: { loadMs, loadedKey: key } });
}

async function transcribeAudio(id, { samples, audioSeconds, chunkLength }) {
  if (!transcriber) {
    throw new Error("Load the STT model before transcribing audio.");
  }
  if (activeOperation) {
    throw new Error(`STT worker is busy with ${activeOperation}.`);
  }

  activeOperation = "transcribe";
  try {
    const audio = new Float32Array(samples);
    const options = {
      return_timestamps: chunkLength > 0,
    };

    if (chunkLength > 0) {
      options.chunk_length_s = chunkLength;
      options.stride_length_s = Math.max(1, Math.round(chunkLength / 6));
    }

    debug(id, {
      kind: "phase",
      phase: "transcribe-start",
      samples: audio.length,
      audioSeconds,
      chunkLength,
      options,
    });

    const startedAt = performance.now();
    const result = await transcriber(audio, options);
    const transcribeMs = performance.now() - startedAt;

    debug(id, {
      kind: "phase",
      phase: "transcribe-complete",
      transcribeMs,
      textLength: result.text?.length ?? 0,
      chunks: result.chunks?.length ?? 0,
    });

    self.postMessage({
      id,
      type: "result",
      payload: {
        audioSeconds,
        chunks: result.chunks ?? [],
        text: result.text ?? "",
        transcribeMs,
      },
    });
  } finally {
    activeOperation = "";
  }
}

async function streamTranscribeAudio(id, { samples, audioSeconds, sequence, maxNewTokens = 96 }) {
  if (!transcriber) {
    throw new Error("Load the STT model before streaming audio.");
  }
  if (activeOperation) {
    throw new Error(`STT worker is busy with ${activeOperation}.`);
  }
  if (transcriber.model.config.model_type !== "whisper" && transcriber.model.config.model_type !== "lite-whisper") {
    throw new Error(`Streaming decoder is only implemented for Whisper models, not ${transcriber.model.config.model_type}.`);
  }

  activeOperation = "stream-transcribe";
  try {
    const audio = new Float32Array(samples);
    const processor = transcriber.processor;
    const tokenizer = transcriber.tokenizer;
    const featureConfig = processor.feature_extractor.config;
    const hopLength = featureConfig.hop_length;
    const timePrecision = featureConfig.chunk_length / transcriber.model.config.max_source_positions;
    let streamedText = "";
    let generatedTokenCount = 0;

    debug(id, {
      kind: "phase",
      phase: "stream-transcribe-start",
      audioSeconds,
      maxNewTokens,
      samples: audio.length,
      sequence,
    });

    const streamer = new WhisperTextStreamer(tokenizer, {
      skip_prompt: true,
      skip_special_tokens: true,
      time_precision: timePrecision,
      callback_function: (text) => {
        if (!text) {
          return;
        }
        streamedText += text;
        self.postMessage({
          id,
          type: "stt-stream-text",
          payload: {
            sequence,
            text,
            fullText: streamedText,
          },
        });
      },
      token_callback_function: (tokens) => {
        generatedTokenCount += tokens.length;
        self.postMessage({
          id,
          type: "stt-stream-token",
          payload: {
            sequence,
            tokenCount: generatedTokenCount,
            tokensAdded: tokens.length,
          },
        });
      },
      on_chunk_start: (time) => {
        self.postMessage({ id, type: "stt-stream-chunk", payload: { phase: "start", sequence, time } });
      },
      on_chunk_end: (time) => {
        self.postMessage({ id, type: "stt-stream-chunk", payload: { phase: "end", sequence, time } });
      },
      on_finalize: () => {
        self.postMessage({
          id,
          type: "stt-stream-finalize",
          payload: {
            sequence,
            tokenCount: generatedTokenCount,
          },
        });
      },
    });

    const startedAt = performance.now();
    const inputs = await processor(audio);
    const featureMs = performance.now() - startedAt;
    const generateStartedAt = performance.now();
    const output = await transcriber.model.generate({
      inputs: inputs.input_features,
      max_new_tokens: maxNewTokens,
      num_frames: Math.floor(audio.length / hopLength),
      return_timestamps: true,
      streamer,
    });
    const generateMs = performance.now() - generateStartedAt;
    const transcribeMs = performance.now() - startedAt;
    const tokenIds = output[0].tolist();
    const text = streamedText.trim() || tokenizer.decode(tokenIds, { skip_special_tokens: true }).trim();

    debug(id, {
      kind: "phase",
      phase: "stream-transcribe-complete",
      featureMs,
      generateMs,
      sequence,
      textLength: text.length,
      tokenCount: generatedTokenCount,
      transcribeMs,
    });

    self.postMessage({
      id,
      type: "result",
      payload: {
        audioSeconds,
        chunks: [],
        featureMs,
        generateMs,
        streamedText: streamedText.trim(),
        text,
        tokenCount: generatedTokenCount,
        transcribeMs,
      },
    });
  } finally {
    activeOperation = "";
  }
}

self.addEventListener("message", async (event) => {
  const { id, type, payload } = event.data;

  try {
    if (type === "load") {
      await loadModel(id, payload);
    } else if (type === "transcribe") {
      await transcribeAudio(id, payload);
    } else if (type === "transcribeStream") {
      await streamTranscribeAudio(id, payload);
    } else {
      throw new Error(`Unknown STT worker message: ${type}`);
    }
  } catch (error) {
    self.postMessage({ id, type: "error", error: serializeError(error) });
  }
});
