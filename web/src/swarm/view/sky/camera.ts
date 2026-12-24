import type { Point } from "./curve";

/** What is on screen: the point (x, y) of the sky shows up at (left, top), this large and turned. */
export interface View extends Point {
  left: number;
  top: number;
  zoom: number;
  turn: number;
}

export function onScreen({ x, y, left, top, zoom, turn }: View, point: Point): Point {
  const right = (point.x - x) * zoom;
  const down = (point.y - y) * zoom;
  if (!turn) return { x: left + right, y: top + down };
  const cos = Math.cos(turn);
  const sin = Math.sin(turn);
  return { x: left + right * cos - down * sin, y: top + right * sin + down * cos };
}

/** The same picture, but held at another point. */
function heldAt(view: View, point: Point): View {
  const { x, y } = onScreen(view, point);
  return { ...view, x: point.x, y: point.y, left: x, top: y };
}

/**
 * The view on the way from one to another, for `t` from 0 to 1. Both are held at the point the closer
 * one looks at. So diving in keeps that point in sight all the way.
 */
export function flight(from: View, to: View, t: number): View {
  const { x, y } = to.zoom >= from.zoom ? to : from;
  const a = heldAt(from, { x, y });
  const b = heldAt(to, { x, y });
  const mix = (p: number, q: number) => p + (q - p) * t;
  return {
    x,
    y,
    left: mix(a.left, b.left),
    top: mix(a.top, b.top),
    zoom: Math.exp(mix(Math.log(a.zoom), Math.log(b.zoom))),
    turn: mix(a.turn, b.turn),
  };
}
