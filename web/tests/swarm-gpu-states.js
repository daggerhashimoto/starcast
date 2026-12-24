/** The position at which the tests compare the row that enters a layer. Both sides use it. */
export const stateAt = (layer, count) => (count - 1 + layer * 31) % count;
