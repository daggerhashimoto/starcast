/**
 * What the slices on one graphics card share: its time, compiled shaders, and the sections that
 * several of them use.
 */

/** The graphics card is gone, or it does not do its work. The processor can still do it. */
export class GpuLost extends Error {
  constructor(why: string) {
    super(`The graphics card cannot go on: ${why}`);
    this.name = "GpuLost";
  }
}

/** The largest buffer that a shader can use. */
export const limitOf = ({ limits }: GPUDevice) => Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize);

/**
 * What some work with the graphics card brings. Fails if the card finds a mistake in the work, or
 * has no memory left, which it only says later. `work` starts right away.
 */
export async function guarded<T>(device: GPUDevice, work: () => T | Promise<T>): Promise<T> {
  device.pushErrorScope("validation");
  device.pushErrorScope("out-of-memory");
  const made = (async () => work())(); // so that it does not matter whether `work` throws or rejects
  const [result, ...errors] = await Promise.all([made, device.popErrorScope(), device.popErrorScope()]);
  const error = errors.find((one) => one !== null);
  if (error) throw new Error(error.message);
  return result;
}

/** Buffers that are freed together. */
export class Buffers {
  readonly #device: GPUDevice;
  readonly #made: GPUBuffer[] = [];

  constructor(device: GPUDevice) {
    this.#device = device;
  }

  empty(size: number, usage: number): GPUBuffer {
    return this.#keep(this.#device.createBuffer({ size, usage }));
  }

  /** `fill` runs right away, so no work is left waiting that a browser could drop. */
  filled(size: number, usage: number, fill: (content: ArrayBuffer) => void): GPUBuffer {
    const buffer = this.#keep(this.#device.createBuffer({ size, usage, mappedAtCreation: true }));
    const content = buffer.getMappedRange();
    // WebKit gives nothing once the graphics card is lost.
    if (content.byteLength < size) throw new GpuLost("It gives no memory.");
    fill(content);
    buffer.unmap();
    return buffer;
  }

  #keep(buffer: GPUBuffer): GPUBuffer {
    this.#made.push(buffer);
    return buffer;
  }

  /** Does nothing the second time. */
  free(): void {
    for (const buffer of this.#made.splice(0)) buffer.destroy();
  }
}

/** A section on the graphics card. */
interface Part {
  content: unknown;
  buffers: Buffers;
  users: number;
}

/** Batches that may be under way at once. With two, there is always one to go on with. */
const AT_ONCE = 2;

const ignore = () => undefined;

export class Shared {
  static readonly #all = new WeakMap<GPUDevice, Shared>();

  readonly #device: GPUDevice;
  readonly #shaders = new Map<string, Promise<GPUComputePipeline>>();
  readonly #parts = new Map<string, Part>();
  #turn: Promise<unknown> = Promise.resolve();
  /** Batches under way, and those that wait until there is room for them. */
  #busy = 0;
  readonly #line: (() => void)[] = [];
  /** Set once the graphics card is gone, and whoever wants to know. */
  lost: GpuLost | null = null;
  readonly #watching = new Set<(error: GpuLost) => void>();

  private constructor(device: GPUDevice) {
    this.#device = device;
    void device.lost.then(({ message }) => {
      this.lost = new GpuLost(message);
      for (const tell of this.#watching) tell(this.lost);
    });
  }

  static on(device: GPUDevice): Shared {
    const shared = this.#all.get(device) ?? new Shared(device);
    this.#all.set(device, shared);
    return shared;
  }

  /** Calls `tell` once the graphics card is lost, or right now. Returns how to stop that. */
  watch(tell: (error: GpuLost) => void): () => void {
    this.#watching.add(tell);
    if (this.lost) tell(this.lost);
    return () => this.#watching.delete(tell);
  }

  /** Waits until one more batch may be handed over. Whoever enters has to leave when it is done. */
  async enter(): Promise<void> {
    if (this.#busy === AT_ONCE) await new Promise<void>((go) => this.#line.push(go));
    else this.#busy++;
  }

  leave(): void {
    const next = this.#line.shift();
    if (next) next();
    else this.#busy--;
  }

  shader(label: string, code: string): Promise<GPUComputePipeline> {
    const make = () => {
      const module = this.#device.createShaderModule({ label, code });
      return this.#device.createComputePipelineAsync({ label, layout: "auto", compute: { module } });
    };
    const shader = this.#shaders.get(code) ?? make();
    this.#shaders.set(code, shader);
    return shader;
  }

  has(name: string): boolean {
    return this.#parts.has(name);
  }

  /**
   * A section by its name. If nobody has it yet, `load` brings it. Only one section is loaded at a
   * time, so whoever wants the same one finds it there afterwards, or loads it if the first one
   * gave up.
   */
  take<T>(name: string, load: (buffers: Buffers) => Promise<T>): Promise<T> {
    const taken = this.#turn.then(async () => {
      if (this.lost) throw this.lost;
      const part = this.#parts.get(name) ?? (await this.#load(load));
      this.#parts.set(name, part);
      part.users++;
      return part.content as T;
    });
    this.#turn = taken.catch(ignore);
    return taken;
  }

  async #load(load: (buffers: Buffers) => Promise<unknown>): Promise<Part> {
    const buffers = new Buffers(this.#device);
    try {
      return { content: await load(buffers), buffers, users: 0 };
    } catch (error) {
      buffers.free();
      throw error;
    }
  }

  /** The other half of `take`. The last one to leave frees the memory. */
  give(name: string): void {
    const part = this.#parts.get(name)!;
    if (--part.users > 0) return;
    this.#parts.delete(name);
    part.buffers.free();
  }
}
