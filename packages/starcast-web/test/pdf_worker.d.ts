/** The package has no types for its worker. */
declare module "pdfjs-dist/build/pdf.worker.min.mjs" {
  export const WorkerMessageHandler: { initializeFromPort(port: MessagePort): void };
}
