type ChatMessage = { role: 'user' | 'assistant'; content: string };

type WorkerMessage =
  | { type: 'status'; message: string }
  | { type: 'token'; text: string }
  | { type: 'done' }
  | { type: 'error'; message: string };

let modelWorker: Worker | null = null;

function getModelWorker(): Worker {
  if (!modelWorker) {
    modelWorker = new Worker(new URL('./localSwarmAi.worker.ts', import.meta.url), {
      type: 'module',
    });
    modelWorker.addEventListener('error', () => {
      modelWorker?.terminate();
      modelWorker = null;
    });
  }
  return modelWorker;
}

export function generateLocalSwarmReply(args: {
  prompt: string;
  history: ChatMessage[];
  telemetry?: unknown;
  onToken: (text: string) => void;
  onStatus?: (message: string) => void;
}): Promise<void> {
  const worker = getModelWorker();

  return new Promise((resolve, reject) => {
    const handleMessage = (event: MessageEvent<WorkerMessage>) => {
      const data = event.data;
      if (data.type === 'status') args.onStatus?.(data.message);
      if (data.type === 'token') args.onToken(data.text);
      if (data.type === 'done') {
        worker.removeEventListener('message', handleMessage);
        resolve();
      }
      if (data.type === 'error') {
        worker.removeEventListener('message', handleMessage);
        reject(new Error(data.message));
      }
    };

    worker.addEventListener('message', handleMessage);
    worker.postMessage({
      prompt: args.prompt,
      history: args.history,
      telemetry: args.telemetry,
    });
  });
}

