import { layoutOf } from "./layout.ts";
import { ownSizes, placeSizes } from "./program.ts";
import { shapeOf } from "./shape.ts";
import { roomOf, sectionsOf } from "./weights.ts";

/**
 * Bytes that layers `lo` to `hi - 1` take. Slices of the same model on the same graphics card share
 * their `sections`. `own` is for one slice alone, with room for the longest conversation.
 *
 * Results come back through some more buffers, a few for every batch that is under way. What is left of
 * every position is in normal memory, `kept` bytes each.
 */
export function memoryFor(config: number[], lo: number, hi: number, limit = 2 ** 27) {
  const shape = shapeOf(config);
  const isLast = hi === shape.layers;
  const rooms = sectionsOf(shape, lo, hi).map((index) => [index, roomOf(shape, index, limit)] as const);
  const pieces = rooms.reduce((sum, [, room]) => sum + room.pieces, 0);
  const { cache, ...others } = ownSizes(layoutOf(shape, hi - lo, limit));
  const own = Object.values(others).reduce((sum, bytes) => sum + bytes, (hi - lo) * cache);
  return {
    sections: new Map(rooms.map(([index, { bytes }]) => [index, bytes])),
    own: own + placeSizes(hi - lo, pieces, isLast),
    kept: 96 + (hi - lo) * (32 * shape.entries + 4 * shape.grouped),
  };
}
