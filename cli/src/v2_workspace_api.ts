/** An optional management surface for gateway members. No project selector, wallet payload,
 * arbitrary profile, signing route, or caller-provided network setting crosses this boundary. */
import type { IncomingMessage } from "node:http";
import { readJsonBody } from "./shared/http.js";
import { CLIENT_NAMES, checkClient } from "./v2_market.js";
import { MarketError } from "./v2_market_store.js";
import type { V2Router } from "./v2_router.js";
import { describeTool, ROLES } from "./v2_workspace.js";
import { readHex, readInteger, readOneOf, readRecord, readString } from "./v2_wire.js";

const deny = () => new MarketError("access_denied", "This workspace action is outside your membership or role.");

export async function memberAction(req: IncomingMessage, router: V2Router, path: string, token: string) {
  const { journal } = router;
  if (!journal) throw deny();
  const { workspace, profile } = journal;
  if (!journal.db.gateway || !profile || req.headers.origin || req.headers["x-api-key"] ||
      req.url !== "/v1/workspace/" + path) throw deny();
  const body = async (...keys: string[]) => {
    if (req.method !== "POST") throw deny();
    const row = readRecord(await readJsonBody(req, 2048), "action");
    if (Object.keys(row).some((k) => !keys.includes(k))) throw deny();
    return row;
  };
  if (path === "accept" || path === "decline") {
    if (!token.startsWith("sci_")) throw deny();
    await body();
    const member = workspace.respond(token, path === "accept");
    return member ? { member_token: member } : { declined: true };
  }
  const actor = workspace.actor(token);
  if (req.method === "GET") {
    if (path === "status") {
      workspace.assert(actor, ROLES);
      return { member: actor, project: workspace.project(actor.project), processor: "customer_gateway", profile };
    }
    if (path === "members") return { members: workspace.members(actor) };
    if (path === "tools") return { tools: workspace.list(actor).map(describeTool) };
    if (path === "audit") return { events: journal.audit(actor) };
    if (path === "activity") return { attempts: journal.activity(actor) };
    throw deny();
  }
  switch (path) {
    case "invite": {
      const { name, role } = await body("name", "role");
      return { invite: workspace.invite(actor, readString(name, "name", 32), readOneOf(role, "role", ROLES)) };
    }
    case "remove": {
      const { name, transfer_to } = await body("name", "transfer_to");
      workspace.remove(actor, readString(name, "name", 32),
        transfer_to === undefined ? undefined : readString(transfer_to, "transfer_to", 32));
      return { removed: true };
    }
    case "budget": {
      const { daily_stroops } = await body("daily_stroops");
      workspace.updateProject(actor, readString(daily_stroops, "daily_stroops", 39));
      return workspace.project(actor.project);
    }
    case "tools/issue": {
      const row = await body("selection_id", "client", "owner", "label", "daily_stroops", "expires_at_unix", "rpm", "concurrent");
      if (row.selection_id !== profile.selection_id) throw deny();
      workspace.assert(actor, ["owner", "developer"]);
      const client = readOneOf(row.client, "client", CLIENT_NAMES);
      checkClient(profile, client);
      if (!(await router.offerings(client)).length) {
        throw new MarketError("no_coverage", "No approved seller is currently eligible for this client.");
      }
      const issued = workspace.issue(actor, {
        client, profile,
        owner: row.owner === undefined ? undefined : readString(row.owner, "owner", 32),
        label: row.label === undefined ? undefined : readString(row.label, "label", 32),
        daily: row.daily_stroops === undefined ? undefined : readString(row.daily_stroops, "daily_stroops", 39),
        expires: row.expires_at_unix === undefined ? undefined : readInteger(row.expires_at_unix, "expires_at_unix") * 1000,
        rpm: row.rpm === undefined ? undefined : readInteger(row.rpm, "rpm"),
        concurrent: row.concurrent === undefined ? undefined : readInteger(row.concurrent, "concurrent"),
      });
      return { id: issued.id, tool_token: issued.secret };
    }
    case "tools/revoke":
    case "tools/rotate": {
      const { id } = await body("id");
      const token = workspace.changeKey(actor, readHex(id, "id", 12), path.endsWith("rotate"));
      return token ? { id, tool_token: token } : { id, revoked: true };
    }
    default: throw deny();
  }
}
