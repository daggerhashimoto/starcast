/** What runs behind the page. Some devices help the person who made a link, some help anybody. Everybody else can ask. */
import { followAddress, opensToEarn, wholePurpose } from "./address.ts";
import { help } from "./helper.ts";
import { host } from "./host.ts";
import { readInvite } from "./link/room.ts";
import type { Swarm } from "./state.ts";

export async function start(swarm: Swarm): Promise<void> {
  followAddress();
  const invite = await readInvite(wholePurpose());
  return invite || opensToEarn() ? help(swarm, invite) : host(swarm);
}
