// A worker for swarm-link-browsers.test.mjs. It does with its port what the page says.
import { FarPort } from "/swarm/link/far.ts";

let port;
let isEcho = false;
let heard = (bytes) => (isEcho ? port.send(bytes) : postMessage(bytes));

onmessage = async ({ data }) => {
  if (data instanceof MessagePort) {
    port = new FarPort(data);
    port.listen({ message: (bytes) => heard(bytes), closed: () => postMessage(null) });
  } else if (data.bytes) port.send(data.bytes);
  else if (data.isOver) port.close();
  else if (data.isEcho) isEcho = true;
  else if (data.rounds) {
    const before = heard;
    const took = [];
    for (let i = 0; i < data.rounds; i++) {
      const start = performance.now();
      const answer = new Promise((resolve) => (heard = resolve));
      port.send(new Uint8Array(6_200));
      await answer;
      took.push(performance.now() - start);
    }
    heard = before;
    postMessage(took);
  }
};
