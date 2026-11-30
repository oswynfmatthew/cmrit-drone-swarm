// Swarm AI's text chat runs in the visitor's browser. The model is downloaded
// from Hugging Face once and then cached by the browser; prompts stay local.
const TRANSFORMERS_MODULE =
  'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.7.2/+esm';
const MODEL_ID = 'onnx-community/SmolLM2-360M-Instruct-ONNX';

type ChatMessage = { role: 'user' | 'assistant'; content: string };

let generatorPromise: Promise<any> | null = null;

async function createGenerator(onStatus?: (message: string) => void) {
  // @ts-ignore Vite must leave this URL external for native browser module loading.
  const transformers = await import(/* @vite-ignore */ TRANSFORMERS_MODULE);
  const options = { dtype: 'q4' };

  if ('gpu' in navigator) {
    try {
      onStatus?.('Loading the free AI model into this browserâ€¦');
      return await transformers.pipeline('text-generation', MODEL_ID, {
        ...options,
        device: 'webgpu',
      });
    } catch (error) {
      console.warn('WebGPU model load failed; trying the CPU runtime.', error);
    }
  }

  onStatus?.('Loading the free AI model (CPU mode)â€¦');
  return transformers.pipeline('text-generation', MODEL_ID, options);
}

export async function generateLocalSwarmReply(args: {
  prompt: string;
  history: ChatMessage[];
  telemetry?: unknown;
  onToken: (text: string) => void;
  onStatus?: (message: string) => void;
}): Promise<void> {
  generatorPromise ??= createGenerator(args.onStatus).catch((error) => {
    generatorPromise = null;
    throw error;
  });
  const generator = await generatorPromise;

  const systemContext = [
    'You are Swarm AI, a helpful general-purpose assistant inside a drone swarm command app.',
    'Answer general questions clearly and honestly. You can help with drone operations, coding, science, writing, and everyday questions.',
    'You do not have internet access. If you are unsure or the question needs current information, say so instead of guessing.',
    'You cannot view uploaded images in this free local mode. Do not claim to have inspected an image.',
    args.telemetry
      ? `Current drone simulation telemetry (use only when relevant): ${JSON.stringify(args.telemetry)}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const messages = [
    { role: 'system', content: systemContext },
    ...args.history.slice(-8),
    { role: 'user', content: args.prompt },
  ];

  const streamer = new (await import(/* @vite-ignore */ TRANSFORMERS_MODULE)).TextStreamer(
    generator.tokenizer,
    {
      skip_prompt: true,
      callback_function: (text: string) => args.onToken(text),
    }
  );

  await generator(messages, {
    max_new_tokens: 256,
    temperature: 0.7,
    do_sample: true,
    streamer,
  });
}

