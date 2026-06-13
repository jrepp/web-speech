import { KokoroTTS } from "kokoro-js";

const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";

let tts = null;
let loadedKey = "";
let activeLoadPromise = null;
let activeLoadKey = "";
let activeOperation = "";

function splitSentences(text) {
  const matches = text.match(/[^.!?\n]+[.!?\n]+|[^.!?\n]+$/g) ?? [text];
  return matches.map((part) => part.trim()).filter(Boolean);
}

function debug(id, payload) {
  self.postMessage({
    id,
    type: "debug",
    payload: {
      atMs: performance.now(),
      ...payload,
    },
  });
}

function serializeError(error) {
  return error instanceof Error ? error.message : String(error);
}

async function loadModel(id, { dtype }) {
  const key = `wasm:${dtype}`;

  if (tts && loadedKey === key) {
    self.postMessage({
      id,
      type: "result",
      payload: { voices: tts.voices, loadMs: 0, cached: true },
    });
    return;
  }

  if (activeLoadPromise) {
    if (activeLoadKey !== key) {
      throw new Error(`Model load already in progress for ${activeLoadKey}.`);
    }

    const result = await activeLoadPromise;
    self.postMessage({
      id,
      type: "result",
      payload: { voices: result.voices, loadMs: 0, cached: true, joinedInFlight: true },
    });
    return;
  }

  debug(id, { kind: "phase", phase: "load-start", dtype });
  const startedAt = performance.now();
  activeLoadKey = key;
  activeLoadPromise = KokoroTTS.from_pretrained(MODEL_ID, {
      dtype,
      device: "wasm",
      progress_callback: (progress) => {
        self.postMessage({ id, type: "progress", payload: progress });
      },
    })
    .then((model) => {
      tts = model;
      loadedKey = key;
      return model;
    })
    .finally(() => {
      activeLoadPromise = null;
      activeLoadKey = "";
    });

  await activeLoadPromise;
  const loadMs = performance.now() - startedAt;
  debug(id, { kind: "phase", phase: "load-complete", dtype, loadMs });

  self.postMessage({ id, type: "result", payload: { voices: tts.voices, loadMs } });
}

async function generateSpeech(id, { text, phonemes, mode = "direct", voice, speed }) {
  if (!tts) {
    throw new Error("Load the model before generating speech.");
  }
  if (activeOperation) {
    throw new Error(`Worker is busy with ${activeOperation}.`);
  }
  if (mode === "phonemes" && !phonemes) {
    throw new Error("Phoneme generation mode requires phonemes.");
  }
  if (mode !== "phonemes" && !text) {
    throw new Error("Direct generation mode requires text.");
  }

  activeOperation = "generate";
  try {
    debug(id, {
      kind: "phase",
      phase: "generate-start",
      mode,
      textLength: text?.length ?? 0,
      phonemeLength: phonemes?.length ?? 0,
      voice,
      speed,
    });
    const generateStartedAt = performance.now();
    const inputText = mode === "phonemes" ? phonemes : text;
    const { input_ids } = tts.tokenizer(inputText, { truncation: true });
    debug(id, {
      kind: "phase",
      phase: "generate-tokenized",
      dims: input_ids.dims,
      mode,
    });
    const audio = await tts.generate_from_ids(input_ids, { voice, speed });
    const generateMs = performance.now() - generateStartedAt;
    debug(id, {
      kind: "phase",
      phase: "generate-complete",
      generateMs,
      sampleRate: audio.sampling_rate,
      samples: audio.audio.length,
    });

    const wavStartedAt = performance.now();
    const wav = audio.toWav();
    const toWavMs = performance.now() - wavStartedAt;
    debug(id, { kind: "phase", phase: "wav-complete", bytes: wav.byteLength, toWavMs });

    self.postMessage(
      {
        id,
        type: "result",
        payload: {
          generateMs,
          samplingRate: audio.sampling_rate,
          toWavMs,
          wav,
        },
      },
      [wav],
    );
  } finally {
    activeOperation = "";
  }
}

async function streamSpeech(id, { text, mode = "direct", voice, speed }) {
  if (!tts) {
    throw new Error("Load the model before streaming speech.");
  }
  if (activeOperation) {
    throw new Error(`Worker is busy with ${activeOperation}.`);
  }
  if (!text) {
    throw new Error("Streaming requires text.");
  }

  activeOperation = "stream";
  debug(id, {
    kind: "phase",
    phase: "stream-start",
    mode,
    textLength: text.length,
    voice,
    speed,
  });

  const sentences = splitSentences(text);
  debug(id, {
    kind: "phase",
    phase: "stream-split",
    chunks: sentences.length,
    sentences,
  });

  const startedAt = performance.now();
  let chunkCount = 0;
  let totalSamples = 0;

  try {
    for (const sentence of sentences) {
      const chunkStartedAt = performance.now();
      const audio = mode === "phonemized"
        ? await tts.generate(sentence, { voice, speed })
        : await (async () => {
            const { input_ids } = tts.tokenizer(sentence, { truncation: true });
            debug(id, {
              kind: "phase",
              phase: "stream-tokenized",
              chunkIndex: chunkCount + 1,
              dims: input_ids.dims,
              mode: "direct",
              text: sentence,
            });
            return tts.generate_from_ids(input_ids, { voice, speed });
          })();
      if (mode === "phonemized") {
        debug(id, {
          kind: "phase",
          phase: "stream-phonemized-and-generated",
          chunkIndex: chunkCount + 1,
          mode,
          text: sentence,
        });
      }
      const samples = audio.audio.slice();
      const chunkMs = (samples.length / audio.sampling_rate) * 1000;
      const synthMs = performance.now() - chunkStartedAt;

      chunkCount += 1;
      totalSamples += samples.length;
      debug(id, {
        kind: "phase",
        phase: "stream-chunk",
        chunkIndex: chunkCount,
        chunkMs,
        sampleRate: audio.sampling_rate,
        samples: samples.length,
        synthMs,
        text: sentence,
      });

      self.postMessage(
        {
          id,
          type: "stream-chunk",
          payload: {
            chunkIndex: chunkCount,
            sampleRate: audio.sampling_rate,
            samples: samples.buffer,
            synthMs,
            text: sentence,
          },
        },
        [samples.buffer],
      );
    }

    const streamMs = performance.now() - startedAt;
    debug(id, {
      kind: "phase",
      phase: "stream-complete",
      chunkCount,
      streamMs,
      totalSamples,
    });

    self.postMessage({
      id,
      type: "result",
      payload: {
        chunkCount,
        mode,
        sampleRate: 24000,
        streamMs,
        totalSamples,
      },
    });
  } finally {
    activeOperation = "";
  }
}

async function generateFromPhonemes(id, { phonemes, voice, speed }) {
  if (!tts) {
    throw new Error("Load the model before generating speech.");
  }
  if (activeOperation) {
    throw new Error(`Worker is busy with ${activeOperation}.`);
  }

  activeOperation = "phoneme-generate";
  try {
    debug(id, {
      kind: "phase",
      phase: "phoneme-generate-start",
      phonemeLength: phonemes.length,
      voice,
      speed,
    });

    const startedAt = performance.now();
    const { input_ids } = tts.tokenizer(phonemes, { truncation: true });
    debug(id, {
      kind: "phase",
      phase: "phoneme-tokenized",
      dims: input_ids.dims,
    });

    const audio = await tts.generate_from_ids(input_ids, { voice, speed });
    const generateMs = performance.now() - startedAt;
    const wavStartedAt = performance.now();
    const wav = audio.toWav();
    const toWavMs = performance.now() - wavStartedAt;

    debug(id, {
      kind: "phase",
      phase: "phoneme-generate-complete",
      generateMs,
      sampleRate: audio.sampling_rate,
      samples: audio.audio.length,
      toWavMs,
    });

    self.postMessage(
      {
        id,
        type: "result",
        payload: {
          generateMs,
          samplingRate: audio.sampling_rate,
          toWavMs,
          wav,
        },
      },
      [wav],
    );
  } finally {
    activeOperation = "";
  }
}

self.addEventListener("message", async (event) => {
  const { id, type, payload } = event.data;

  try {
    if (type === "load") {
      await loadModel(id, payload);
    } else if (type === "generate") {
      await generateSpeech(id, payload);
    } else if (type === "stream") {
      await streamSpeech(id, payload);
    } else if (type === "generateFromPhonemes") {
      await generateFromPhonemes(id, payload);
    } else {
      throw new Error(`Unknown worker message: ${type}`);
    }
  } catch (error) {
    self.postMessage({ id, type: "error", error: serializeError(error) });
  }
});
