/**
 * Connects a port to a worker. Browsers only make connections on the page, and the engine runs in a worker.
 * If the browser can do it, the worker gets channels of its own, and no message has to wait for the page:
 *
 *     const { port1, port2 } = new MessageChannel();
 *     bridge(port, port1);
 *     worker.postMessage(port2, [port2]);          // in the worker: new FarPort(port2)
 *
 * Between the two ends, bytes are messages, an empty one is the end, and text are words that look after the
 * connection. The page also says by which way the messages go.
 */
import { later } from "../later.ts";
import type { Port } from "../port.ts";
import { post } from "./far.ts";
import { RtcPort } from "./rtc.ts";

/** When one side ends, the other one does too. Resolves once that has happened. */
export function bridge(port: Port, worker: MessagePort): Promise<void> {
  const over = later();
  worker.onmessage = ({ data }: MessageEvent<Uint8Array | string>) => {
    if (typeof data === "string") (port as RtcPort).hear(data);
    else if (data.length > 0) port.send(data);
    else port.close();
  };
  if (port instanceof RtcPort) port.lend((way) => worker.postMessage(way, way.channel ? [way.channel] : []));
  port.listen({
    message: (bytes) => post(worker, bytes),
    closed() {
      worker.postMessage(new Uint8Array());
      worker.close();
      over.resolve();
    },
  });
  return over.promise;
}
