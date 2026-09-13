export interface WorkerTransport {
  post(message: unknown, transfer?: readonly Transferable[]): void;
  onMessage(listener: (message: unknown) => void): () => void;
  onError?(listener: (error: unknown) => void): () => void;
  terminate?(): void;
}

export function browserWorkerTransport(worker: Worker): WorkerTransport {
  return {
    post(message, transfer = []) { worker.postMessage(message, [...transfer]); },
    onMessage(listener) {
      const receive = (event: MessageEvent<unknown>) => listener(event.data);
      worker.addEventListener("message", receive);
      return () => worker.removeEventListener("message", receive);
    },
    onError(listener) {
      const fail = (event: ErrorEvent) => listener(event.error ?? new Error(event.message));
      const malformed = (event: MessageEvent<unknown>) => listener(new Error(`worker could not deserialize a message: ${String(event.data)}`));
      worker.addEventListener("error", fail);
      worker.addEventListener("messageerror", malformed);
      return () => {
        worker.removeEventListener("error", fail);
        worker.removeEventListener("messageerror", malformed);
      };
    },
    terminate() { worker.terminate(); },
  };
}

export interface WorkerGlobalEndpoint {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
  removeEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
}

export function workerGlobalTransport(worker: WorkerGlobalEndpoint): WorkerTransport {
  return {
    post(message, transfer = []) { worker.postMessage(message, [...transfer]); },
    onMessage(listener) {
      const receive = (event: MessageEvent<unknown>) => listener(event.data);
      worker.addEventListener("message", receive);
      return () => worker.removeEventListener("message", receive);
    },
  };
}
