/** The part of WebGPU that the engine uses. TypeScript 5.8 does not know it yet. */

interface GPUBuffer {
  mapAsync(mode: number, offset?: number, size?: number): Promise<void>;
  getMappedRange(offset?: number, size?: number): ArrayBuffer;
  unmap(): void;
  destroy(): void;
}
interface GPUShaderModule {
  readonly label: string;
}
interface GPUBindGroupLayout {
  readonly label: string;
}
interface GPUBindGroup {
  readonly label: string;
}
interface GPUComputePipeline {
  getBindGroupLayout(index: number): GPUBindGroupLayout;
}
interface GPUCommandBuffer {
  readonly label: string;
}
interface GPUComputePassEncoder {
  setPipeline(pipeline: GPUComputePipeline): void;
  setBindGroup(index: number, group: GPUBindGroup): void;
  dispatchWorkgroups(x: number, y?: number, z?: number): void;
  end(): void;
}
interface GPUCommandEncoder {
  beginComputePass(): GPUComputePassEncoder;
  copyBufferToBuffer(from: GPUBuffer, fromOffset: number, to: GPUBuffer, toOffset: number, size: number): void;
  finish(): GPUCommandBuffer;
}
interface GPUQueue {
  submit(commands: GPUCommandBuffer[]): void;
  writeBuffer(buffer: GPUBuffer, offset: number, data: ArrayBufferView | ArrayBuffer): void;
}
interface GPUError {
  readonly message: string;
}
interface GPUDevice {
  readonly queue: GPUQueue;
  readonly limits: { readonly maxBufferSize: number; readonly maxStorageBufferBindingSize: number };
  readonly lost: Promise<{ readonly message: string }>;
  createBuffer(options: { size: number; usage: number; mappedAtCreation?: boolean }): GPUBuffer;
  createShaderModule(options: { code: string; label?: string }): GPUShaderModule;
  createComputePipelineAsync(options: {
    layout: "auto";
    compute: { module: GPUShaderModule };
    label?: string;
  }): Promise<GPUComputePipeline>;
  createBindGroup(options: {
    layout: GPUBindGroupLayout;
    entries: { binding: number; resource: { buffer: GPUBuffer } }[];
  }): GPUBindGroup;
  createCommandEncoder(): GPUCommandEncoder;
  pushErrorScope(filter: "out-of-memory" | "validation"): void;
  popErrorScope(): Promise<GPUError | null>;
}
declare const GPUBufferUsage: Record<"MAP_READ" | "COPY_SRC" | "COPY_DST" | "UNIFORM" | "STORAGE", number>;
declare const GPUMapMode: { READ: number };
