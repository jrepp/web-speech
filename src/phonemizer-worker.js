import { phonemize } from "phonemizer";

let activeOperation = "";

function debug(id, payload) {
  self.postMessage({
    id,
    type: "debug",
    payload: {
      atMs: performance.now(),
      domain: "phonemizer",
      ...payload,
    },
  });
}

function serializeError(error) {
  return error instanceof Error ? error.message : String(error);
}

async function runPhonemize(id, { text, language }) {
  if (activeOperation) {
    throw new Error(`Phonemizer worker is busy with ${activeOperation}.`);
  }

  activeOperation = "phonemize";
  try {
    debug(id, {
      kind: "phase",
      phase: "phonemize-start",
      language,
      textLength: text.length,
    });

    const startedAt = performance.now();
    const result = await phonemize(text, language);
    const phonemes = result.join(" ");
    const phonemizeMs = performance.now() - startedAt;

    debug(id, {
      kind: "phase",
      phase: "phonemize-complete",
      language,
      phonemeLength: phonemes.length,
      phonemizeMs,
    });

    self.postMessage({
      id,
      type: "result",
      payload: {
        language,
        phonemes,
        phonemizeMs,
      },
    });
  } finally {
    activeOperation = "";
  }
}

self.addEventListener("message", async (event) => {
  const { id, type, payload } = event.data;

  try {
    if (type === "phonemize") {
      await runPhonemize(id, payload);
    } else {
      throw new Error(`Unknown phonemizer worker message: ${type}`);
    }
  } catch (error) {
    self.postMessage({ id, type: "error", error: serializeError(error) });
  }
});
