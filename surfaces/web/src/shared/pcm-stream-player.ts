export const pcmMediaType = 'application/vnd.mangekyo.pcm-stream';
const inputRate = 24_000;
const prebuffer = 1_440;
const capacity = 2 * inputRate;
const maxFrame = 16_384;

// One ring and fractional cursor shared by the worklet and the AudioBuffer fallback.
class PcmQueue {
  private samples = new Float32Array(capacity);
  private head = 0;
  private count = 0;
  private phase = 0;
  private ready = false;
  done = false;
  rate = 1;

  push(buffer: ArrayBuffer) {
    const pcm = new DataView(buffer);
    for (let i = 0; i < pcm.byteLength; i += 2) {
      this.samples[(this.head + this.count++) % capacity] = pcm.getInt16(i, true) / 32768;
    }
  }

  render(output: Float32Array, sampleRate: number) {
    if (!this.ready) this.ready = this.count >= prebuffer || this.done;
    const step = (this.rate * inputRate) / sampleRate;
    let rendered = 0,
      consumed = 0;
    while (this.ready && (this.count > Math.ceil(step) || (this.done && this.count > 0)) && rendered < output.length) {
      const a = this.samples[this.head]!;
      const b = this.count > 1 ? this.samples[(this.head + 1) % capacity]! : a;
      output[rendered++] = a + (b - a) * this.phase;
      this.phase += step;
      const advance = Math.min(this.count, Math.floor(this.phase));
      this.phase -= advance;
      this.head = (this.head + advance) % capacity;
      this.count -= advance;
      consumed += advance;
    }
    if (rendered < output.length) this.ready = false;
    return { rendered, consumed, ended: this.done && this.count === 0 };
  }
}

type PcmMessage = { pcm: ArrayBuffer } | { done: true } | { rate: number };
type PcmProgress = { consumed: number; played: boolean; ended: boolean };
declare const AudioWorkletProcessor: { new (): { port: MessagePort } };
declare const sampleRate: number;
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

// The same source is bundled as a separate same-origin module for the worklet.
if (typeof AudioWorkletProcessor !== 'undefined' && typeof registerProcessor === 'function') {
  registerProcessor(
    'mangekyo-pcm',
    class extends AudioWorkletProcessor {
      private queue = new PcmQueue();
      private consumed = 0;
      private played = false;

      constructor() {
        super();
        this.port.onmessage = ({ data }: MessageEvent<PcmMessage>) => {
          if ('pcm' in data) this.queue.push(data.pcm);
          else if ('rate' in data) this.queue.rate = data.rate;
          else this.queue.done = true;
        };
      }

      process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
        const channel = outputs[0]?.[0];
        if (!channel) return true;
        const { consumed, rendered, ended } = this.queue.render(channel, sampleRate);
        this.consumed += consumed;
        if (this.consumed >= 480 || (!this.played && rendered > 0) || ended) {
          this.played ||= rendered > 0;
          this.port.postMessage({ consumed: this.consumed, played: this.played, ended } satisfies PcmProgress);
          this.consumed = 0;
        }
        return !ended;
      }
    },
  );
}

function bufferOutput(context: AudioContext, gain: GainNode, progress: (update: PcmProgress) => void) {
  const queue = new PcmQueue();
  const sources = new Set<AudioBufferSourceNode>();
  let next = 0;
  let drained = false;
  const timer = setInterval(() => {
    if (context.state !== 'running' || drained || next > context.currentTime + 0.04) return;
    const chunk = context.createBuffer(1, Math.ceil(context.sampleRate * 0.02), context.sampleRate);
    const { rendered, consumed, ended } = queue.render(chunk.getChannelData(0), context.sampleRate);
    drained = ended;
    if (!rendered) {
      if (drained && !sources.size) progress({ consumed, played: false, ended: true });
      return;
    }
    const source = context.createBufferSource();
    source.buffer = chunk;
    source.connect(gain);
    sources.add(source);
    source.onended = () => {
      sources.delete(source);
      source.disconnect();
      progress({ consumed, played: false, ended: drained && !sources.size });
    };
    const at = Math.max(next, context.currentTime + 0.005);
    source.start(at);
    progress({ consumed: 0, played: true, ended: false });
    next = at + chunk.duration;
  }, 10);
  return {
    send(message: PcmMessage) {
      if ('pcm' in message) queue.push(message.pcm);
      else if ('rate' in message) queue.rate = message.rate;
      else queue.done = true;
    },
    close() {
      clearInterval(timer);
      for (const source of sources) {
        source.onended = null;
        source.stop();
        source.disconnect();
      }
      sources.clear();
    },
  };
}

export async function openPcmPlayer(context: AudioContext, module: Promise<void>, signal: AbortSignal) {
  let queued = 0;
  let space: (() => void) | undefined;
  const started = Promise.withResolvers<void>();
  const drained = Promise.withResolvers<boolean>();
  let closed = false;
  const progress = ({ consumed, played, ended }: PcmProgress) => {
    queued -= consumed;
    space?.();
    if (played) started.resolve();
    if (ended) drained.resolve(true);
  };
  const gain = context.createGain();
  let output: { send(message: PcmMessage): void; close(): void };
  try {
    await module;
    signal.throwIfAborted();
    const node = new AudioWorkletNode(context, 'mangekyo-pcm', { numberOfInputs: 0, outputChannelCount: [1] });
    node.port.onmessage = ({ data }: MessageEvent<PcmProgress>) => progress(data);
    node.onprocessorerror = () => stop();
    node.connect(gain);
    output = {
      send: (message: PcmMessage) => node.port.postMessage(message, 'pcm' in message ? [message.pcm] : []),
      close: () => {
        node.port.close();
        node.disconnect();
      },
    };
  } catch {
    signal.throwIfAborted();
    output = bufferOutput(context, gain, progress);
  }
  gain.connect(context.destination);

  function stop() {
    if (closed) return;
    closed = true;
    gain.gain.value = 0;
    gain.disconnect();
    output.close();
    space?.();
    drained.resolve(false);
  }
  signal.addEventListener('abort', stop, { once: true });
  return {
    started: started.promise,
    drained: drained.promise,
    setRate: (rate: number) => output.send({ rate }),
    finish: () => output.send({ done: true }),
    async push(pcm: ArrayBuffer) {
      const samples = pcm.byteLength / 2;
      while (!closed && !signal.aborted && queued + samples > capacity)
        await new Promise<void>(resolve => {
          space = resolve;
        });
      signal.throwIfAborted();
      if (closed) throw new Error('PCM playback stopped');
      space = undefined;
      queued += samples;
      output.send({ pcm });
    },
    close() {
      signal.removeEventListener('abort', stop);
      stop();
    },
  };
}

export async function readPcmFrames(response: Response, push: (pcm: ArrayBuffer) => Promise<void>, signal: AbortSignal) {
  if (response.headers.get('x-audio-format') !== 'pcm16le;rate=24000;channels=1' || !response.body) {
    await response.body?.cancel();
    throw new Error('Invalid PCM format');
  }
  const reader = response.body.getReader();
  const header = new Uint8Array(5);
  let used = 0;
  let payload: Uint8Array<ArrayBuffer> | undefined;
  let audio = false;
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) throw new Error('Incomplete PCM stream');
      let offset = 0;
      while (offset < value.length) {
        const target = payload ?? header;
        const length = Math.min(value.length - offset, target.length - used);
        target.set(value.subarray(offset, offset + length), used);
        used += length;
        offset += length;
        if (used < target.length) continue;
        used = 0;
        if (payload) {
          if (header[0] === 2) throw new Error(new TextDecoder('utf-8', { fatal: true }).decode(payload));
          await push(payload.buffer);
          audio = true;
          payload = undefined;
          continue;
        }
        const size = new DataView(header.buffer).getUint32(1);
        if (header[0] === 1 && size === 0 && audio && offset === value.length) return;
        if (
          !(
            (header[0] === 0 && size > 0 && size + header.length <= maxFrame && size % 2 === 0) ||
            (header[0] === 2 && size > 0 && size <= 128)
          )
        )
          throw new Error('Invalid PCM frame');
        payload = new Uint8Array(size);
      }
    }
  } finally {
    signal.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
