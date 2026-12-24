/**
 * Makes sure that the graphics card did all its work.
 *
 * A browser may drop work without a word. WebKit does so when an iPhone puts the page in the
 * background, or when another program crashes the graphics card. Reading the results back still
 * works then, but they are the numbers of an earlier run, and signing those costs a device its
 * stake.
 *
 * So everything that is handed over at once ends with this step. It adds the number of the run to a
 * sum, which comes back with every result. If anything was ever left out, the sum is too small from
 * then on.
 */

import { DATA, RUN, constants, uses } from "./layout.ts";
import type { Shape } from "./shape.ts";

export const receipt = (shape: Shape) => /* wgsl */ `
${constants(shape)}
${uses(RUN, DATA)}

@compute @workgroup_size(1)
fn main() {
  data[run.receipt] += run.number;
}
`;
