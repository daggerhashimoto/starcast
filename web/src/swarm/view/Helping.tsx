import { useState } from "react";
import type { Device, State } from "../state";
import { Figures } from "./Figures";
import { Payout, SendForm } from "./Payout";
import { useActions, useDevices, useSwarm } from "./useSwarm";
import { Live } from "./Live";
import { count, isStaking, layersOf, megabytes, readsTheChat } from "./words";

/** What somebody sees who opened a room's link: their own device, at work. The chat stays with who asks. */
export function Helping() {
  const actions = useActions();
  const id = useSwarm((s) => s.me);
  const device = useDevices().find((d) => d.id === id);
  const problem = useSwarm((s) => s.problem);
  const needsTap = useSwarm((s) => s.needsTap);
  const staking = useSwarm((s) => s.devices.some((d) => d.id === id && isStaking(s, d)));
  const payout = useSwarm((s) => s.payout);
  const canSend = actions?.payOut !== undefined && !payout;
  const [left, setLeft] = useState(false);
  const [sending, setSending] = useState(false);

  if (sending)
    return (
      <Words title="Send it to your wallet">
        <p>Everything this device has earned goes there, together with its stake. It stops helping then.</p>
        <SendForm onSent={() => (setSending(false), setLeft(true))} />
        <div className="sw-choices">
          <button className="sc-button" onClick={() => setSending(false)}>
            Not now
          </button>
        </div>
      </Words>
    );
  if (problem || left || device?.step === "gone")
    return (
      <Words title={problem ? "This did not work" : payout ? outTitle(payout) : "You are not part of the AI right now"}>
        {payout && !problem ? (
          <Payout />
        ) : (
          <p>{problem ?? "Join, and this device takes a slice and gets paid for every word."}</p>
        )}
        {canSend && !problem && <p>What it has stays on Stellar until then, or goes to your wallet.</p>}
        <div className="sw-choices">
          <button className="sc-primary" onClick={() => (actions ? (setLeft(false), actions.join()) : location.reload())}>
            {problem ? "Try again" : "Join the AI"}
          </button>
          {canSend && !problem && <ToWallet onClick={() => setSending(true)} />}
          <a className="sc-button" href="/swarm/">
            Start your own
          </a>
        </div>
      </Words>
    );
  if (!device)
    return (
      <Words title="Getting ready">
        <p>One moment.</p>
      </Words>
    );
  return (
    <Words title={staking ? `Your ${device.kind} is getting ready` : titleOf(device)}>
      {staking ? (
        <p>
          It puts some test money at stake on Stellar, so that others can trust it. The first time, that can
          take half a minute.
        </p>
      ) : (
        <Doing device={device} />
      )}
      {(device.step === "ready" || device.step === "waiting") && <Figures id={device.id} />}
      {needsTap && <p className="sw-tap">Tap once, so that the screen stays on.</p>}
      <div className="sw-choices">
        <button className="sc-button" onClick={() => (setLeft(true), actions?.leave())}>
          Leave
        </button>
        {canSend && !staking && <ToWallet onClick={() => setSending(true)} />}
      </div>
      <Payout brief />
      <small className="sw-quiet">
        {device.step === "waiting"
          ? "Keep this page open. A slice can have 100 MB or more, so better use Wi-Fi."
          : "It earns test money for as long as this page is open. Leaving costs nothing."}
      </small>
    </Words>
  );
}

function Words({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="sw-main sw-helping">
      <h1>{title}</h1>
      <p className="sr-only" role="status">
        {title}
      </p>
      {children}
    </main>
  );
}

const ToWallet = ({ onClick }: { onClick: () => void }) => (
  <button className="sc-button" onClick={onClick}>
    Send it to my wallet
  </button>
);

const outTitle = ({ isPaid }: { isPaid: boolean }) => (isPaid ? "Your money is there" : "Your money is on its way");

function titleOf(device: Device): string {
  const { kind, step } = device;
  if (step === "caught") return `Your ${kind} got a number wrong`;
  if (step === "waiting") return `Your ${kind} is waiting for somebody`;
  return `Your ${kind} is ${step === "ready" ? "now part of" : "joining"} the AI`;
}

function Doing({ device }: { device: Device }) {
  const { step, layers, id } = device;
  const all = useSwarm((s) => s.model?.layers);
  const reads = useSwarm((s) => readsTheChat(s, device));
  // At first it only knows that there is a slice for it, and not how large that is.
  const loaded = ({ devices }: State) => {
    const { bytes, loaded } = devices.find((d) => d.id === id) ?? device;
    return bytes ? `: ${megabytes(bytes * loaded)} of ${megabytes(bytes)}` : "";
  };
  if (step === "waiting") return <Waiting />;
  if (step === "connecting") return <p>Saying hello to the others.</p>;
  if (step === "downloading")
    return (
      <p>
        Downloading its slice
        <Live read={loaded} />.
      </p>
    );
  if (step === "stalled")
    return (
      <p>
        No connection. What it has stays here
        <Live read={loaded} />. The rest comes as soon as there is one again.
      </p>
    );
  if (step === "verifying") return <p>Checking the fingerprint of every number it got.</p>;
  if (step === "caught") return <p>It lost what it had at stake, and nobody uses it any more.</p>;
  return (
    <p>
      It runs {layers && layersOf(layers)} of {all}.{" "}
      {reads
        ? "That is at an end of the AI, where the words are, so your device can read the chat."
        : "Only numbers pass through it. You can’t read the chat."}
    </p>
  );
}

/** Nobody needs it yet. How long that takes depends on the others in the lobby. */
function Waiting() {
  const { rooms = 0, devices = 0 } = useSwarm((s) => s.lobby) ?? {};
  return (
    <>
      <p>As soon as somebody needs one more device, it gets a slice of their AI and earns test money for every word.</p>
      {rooms + devices > 0 && (
        <p>
          {rooms > 0 && `${count(rooms, "person", "people")} could use one. `}
          {devices > 0 && `${count(devices, "other device")} ${devices === 1 ? "is" : "are"} waiting, too.`}
        </p>
      )}
    </>
  );
}
