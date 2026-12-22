import { useEffect, useRef } from "react";
import { scene } from "../shell/scene";
import { strip } from "../shell/strip";
import { LOW, share, useReading } from "../shell/reading";
import { MoneyLeft } from "./kit";
import "./ribbon.css";

/**
 * The green ribbon is the budget: it drains as tokens arrive and fills when money comes back.
 * The shell puts it on every page, so a page never needs its own.
 */
export function Ribbon({ size }: { size: "scene" | "strip" }) {
  return size === "scene" ? <Scene /> : <Strip />;
}

function Scene() {
  const reading = useReading();
  const { key, left, cap, name } = reading;
  const host = useRef<HTMLDivElement>(null);
  const first = useRef(reading);
  const ribbon = useRef<ReturnType<typeof scene>>(undefined);
  useEffect(() => {
    const el = host.current!;
    const canvas = (part: string) => el.querySelector<HTMLCanvasElement>(`.nx-ribbon-${part}`)!;
    ribbon.current = scene(
      {
        host: el,
        light: canvas("light"),
        dust: canvas("dust"),
        glass: canvas("glass"),
        front: canvas("front"),
        figure: el.querySelector<HTMLElement>(".nx-ribbon-figure")!,
      },
      first.current,
    );
    return () => ribbon.current?.destroy();
  }, []);
  useEffect(() => ribbon.current?.read({ key, left, cap }), [key, left, cap]);
  return (
    <div className="nx-ribbon is-scene" ref={host} aria-hidden="true">
      <canvas className="nx-ribbon-light" />
      <canvas className="nx-ribbon-dust" />
      <canvas className="nx-ribbon-glass" />
      <canvas className="nx-ribbon-front" />
      <div className={`nx-ribbon-figure${share(reading) < LOW ? " is-low" : ""}`}>
        <div key={key}>
          <MoneyLeft id={key} left={left} cap={cap} />
          <span>left in {name}</span>
        </div>
      </div>
    </div>
  );
}

function Strip() {
  const { parts } = useReading();
  const host = useRef<HTMLDivElement>(null);
  const first = useRef(parts);
  const ribbon = useRef<ReturnType<typeof strip>>(undefined);
  useEffect(() => {
    const el = host.current!;
    ribbon.current = strip(el, el.querySelector("canvas")!, first.current);
    return () => ribbon.current?.destroy();
  }, []);
  useEffect(() => ribbon.current?.read(parts), [parts]);
  return (
    <div className="nx-ribbon is-strip" ref={host} aria-hidden="true">
      <canvas />
    </div>
  );
}
