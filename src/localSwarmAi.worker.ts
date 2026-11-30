const TRANSFORMERS_MODULE =
  'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.2/+esm';
const MODEL_ID = 'onnx-community/SmolLM2-360M-Instruct-ONNX';

type ChatMessage = { role: 'user' | 'assistant'; content: string };
type ChatRequest = { prompt: string; history: ChatMessage[]; telemetry?: unknown };

let transformersPromise: Promise<any> | null = null;
let generatorPromise: Promise<any> | null = null;

async function getTransformers() {
  transformersPromise ??= import(/* @vite-ignore */ TRANSFORMERS_MODULE).catch((error) => {
    transformersPromise = null;
    throw error;
  });
  return transformersPromise;
}

async function createGenerator() {
  const transformers = await getTransformers();
  // Keep CPU fallback from monopolizing a laptop's processor.
  transformers.env.backends.onnx.wasm.numThreads = 2;
  const options = { dtype: 'q4' };

  if (typeof navigator !== 'undefined' && 'gpu' in navigator) {
    try {
      postMessage({ type: 'status', message: 'Loading the free AI model (first download is about 370 MB)...' });
      return await transformers.pipeline('text-generation', MODEL_ID, {
        ...options,
        device: 'webgpu',
      });
    } catch (error) {
      console.warn('WebGPU model load failed; trying the CPU runtime.', error);
    }
  }

  postMessage({ type: 'status', message: 'Loading the free AI model in CPU mode (first download is about 370 MB)...' });
  return transformers.pipeline('text-generation', MODEL_ID, options);
}

self.addEventListener('message', async (event: MessageEvent<ChatRequest>) => {
  try {
    generatorPromise ??= createGenerator().catch((error) => {
      generatorPromise = null;
      throw error;
    });
    const [generator, transformers] = await Promise.all([generatorPromise, getTransformers()]);
    const { prompt, history, telemetry } = event.data;

    const systemContext = [
      'You are Swarm AI, a helpful general-purpose assistant inside a drone swarm command app.',
      'Answer general questions clearly and honestly. You can help with drone operations, coding, science, writing, and everyday questions.',
      'You do not have internet access. If you are unsure or the question needs current information, say so instead of guessing.',
      'You cannot view uploaded images in this free local mode. Do not claim to have inspected an image.',
      telemetry
        ? `Current drone simulation telemetry (use only when relevant): ${JSON.stringify(telemetry)}`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    const messages = [
      { role: 'system', content: systemContext },
      ...history.slice(-8),
      { role: 'user', content: prompt },
    ];
    const streamer = new transformers.TextStreamer(generator.tokenizer, {
      skip_prompt: true,
      callback_function: (text: string) => postMessage({ type: 'token', text }),
    });

    await generator(messages, {
      max_new_tokens: 256,
      temperature: 0.7,
      do_sample: true,
      streamer,
    });
    postMessage({ type: 'done' });
  } catch (error) {
    postMessage({
      type: 'error',
      message: error instanceof Error ? error.message : 'The free local model could not start.',
    });
  }
});

