export function createWorkerClient({
  createWorker,
  name,
  onErrorResult = null,
  onResult = null,
  onUnhandledMessage = null,
  onWorkerError = null,
  shouldHandleMessage = null,
}) {
  let requestId = 0;
  let worker = null;
  const pendingRequests = new Map();

  function rejectPending(error) {
    for (const request of pendingRequests.values()) {
      request.reject(error);
    }
    pendingRequests.clear();
  }

  function startWorker() {
    worker = createWorker();
    worker.addEventListener("message", handleMessage);
    worker.addEventListener("error", handleWorkerError);
  }

  function restart() {
    if (worker) {
      worker.terminate();
    }
    startWorker();
  }

  function reset(message = `${name} worker was restarted.`) {
    if (worker) {
      worker.terminate();
    }
    rejectPending(new Error(message));
    startWorker();
  }

  function handleMessage(event) {
    const data = event.data;
    if (shouldHandleMessage?.(data) === true) {
      return;
    }

    const { id, type, payload, error } = data;
    const request = pendingRequests.get(id);
    if (!request) {
      onUnhandledMessage?.(data);
      return;
    }

    pendingRequests.delete(id);
    if (type === "error") {
      const workerError = new Error(error);
      onErrorResult?.(workerError, data);
      request.reject(workerError);
    } else {
      onResult?.(payload, data);
      request.resolve(payload);
    }
  }

  function handleWorkerError(event) {
    const error = new Error(event.message || `${name} worker failed`);
    rejectPending(error);
    restart();
    onWorkerError?.(error, event);
  }

  function call(type, payload = {}, transfer = []) {
    const id = ++requestId;

    return new Promise((resolve, reject) => {
      pendingRequests.set(id, { resolve, reject });
      worker.postMessage({ id, type, payload }, transfer);
    });
  }

  startWorker();

  return {
    call,
    reset,
  };
}
