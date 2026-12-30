/** The local operator provisions a device. Project roles can delegate only within that project.
 * Membership and inference credentials use separate token types, verifiers and entry points. */
import {
  CLIENT_NAMES, ENDPOINTS, type ClientName, type Selection, checkClient, conversationSeller, readSelection,
} from "./v2_market.js";
import { MarketError, MarketStore, randomHex, sameDigest } from "./v2_market_store.js";
import { MAX_I128, canonicalHashHex, readDecimal, readInteger, readOneOf } from "./v2_wire.js";

export const ROLES = ["owner", "developer", "finance", "analyst", "support", "seller"] as const;
export type Role = (typeof ROLES)[number];
export interface Actor { project: string; name: string; role: Role | "operator" }
interface Member {
  project: string; name: string; role: Role; verifier: string;
  status: "invited" | "active" | "removed" | "declined"; expires: number;
}
export interface Tool {
  id: string; project: string; owner: string; client: ClientName; label: string;
  profile: Selection; expires: number; daily: string; rpm: number; concurrent: number;
  suffix: string; created: number; used: number | null; revoked: number | null;
  generation: number;
}
interface SavedTool extends Omit<Tool, "profile"> { profile: string; verifier: string }
export interface IssueOptions {
  profile: Selection;
  client: ClientName;
  owner?: string;
  label?: string;
  daily?: string;
  expires?: number;
  rpm?: number;
  concurrent?: number;
}
export interface Principal { tool: Tool; verifier: string }
export interface Project { id: string; daily: string; ceiling: string; archived: number }
/** Deliver a fresh token before COMMIT. An unwritable output must not silently rotate a key. */
export type Deliver = (token: string) => void;

const denied = () => new MarketError("access_denied", "This action is outside your project or role.");
const invalidKey = () => new MarketError("invalid_tool_key",
  "A current inference key for this profile is required. Check the scope, expiry and rotation status.", 401);

export function projectName(value: string): string {
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(value) || value === "operator") {
    throw new MarketError("invalid_name", "Use a short lowercase project or member ID.");
  }
  return value;
}

export function localOperator(project = "personal"): Actor {
  return { name: "operator", role: "operator", project: projectName(project) };
}

function publicTool({ verifier: _verifier, profile, ...tool }: SavedTool): Tool {
  return { ...tool, profile: readSelection(JSON.parse(profile)) };
}

export function describeTool(tool: Tool) {
  const { profile, ...metadata } = tool;
  const primary = conversationSeller(profile, tool.client);
  const sellers = primary ? profile.sellers.slice(0, 1) : profile.sellers;
  return {
    ...metadata, selection_id: profile.selection_id, model: profile.service_id,
    endpoint: ENDPOINTS[profile.protocol], max_turn_stroops: profile.max_turn_stroops,
    max_output_tokens: profile.max_output_tokens, sellers: sellers.map((s) => s.seller_id),
    processors: sellers.map((s) => s.processors),
  };
}

export class Workspace {
  constructor(readonly db: MarketStore, private readonly now: () => number = Date.now) {}

  project(id: string, allowArchived = false): Project {
    const project = this.db.one<Project>("SELECT * FROM projects WHERE id=?", id);
    if (!project || (project.archived && !allowArchived)) throw denied();
    return project;
  }

  #member(project: string, name: string): Member {
    const row = this.db.one<Member>("SELECT * FROM members WHERE project=? AND name=?", project, name);
    if (!row) throw denied();
    return row;
  }

  assert(actor: Actor, roles: readonly Role[], allowArchived = false): void {
    this.project(actor.project, allowArchived);
    if (actor.role === "operator") return;
    const member = this.#member(actor.project, actor.name);
    if (member.status !== "active" || member.role !== actor.role || !roles.includes(actor.role)) throw denied();
  }

  actor(secret: string): Actor {
    if (!/^scm_[0-9a-f]{64}$/.test(secret)) throw denied();
    const member = this.db.one<Member>("SELECT * FROM members WHERE verifier=?", this.db.digest("member", secret));
    if (!member || member.status !== "active") throw denied();
    return { project: member.project, name: member.name, role: member.role };
  }

  /** The initial owner is invited in the same transaction as project creation. */
  create(project: string, daily: string, owner: string, deliver?: Deliver): string {
    projectName(project);
    if (!this.db.gateway || project === "personal") throw denied();
    readDecimal(daily, "daily", MAX_I128);
    return this.db.transaction(() => {
      this.db.run("INSERT INTO projects (id,daily,ceiling) VALUES (?,?,?)", project, daily, daily);
      this.db.audit(project, "operator", "project_created");
      return this.#invite(localOperator(project), owner, "owner", deliver);
    });
  }

  invite(actor: Actor, name: string, role: Role, deliver?: Deliver): string {
    return this.db.transaction(() => this.#invite(actor, name, role, deliver));
  }

  #invite(actor: Actor, name: string, role: Role, deliver?: Deliver): string {
    this.assert(actor, ["owner"]);
    if (!this.db.gateway) throw denied();
    projectName(name);
    readOneOf(role, "role", ROLES);
    const invite = "sci_" + randomHex(32);
    const existing = this.db.one<Member>("SELECT * FROM members WHERE project=? AND name=?", actor.project, name);
    if (existing && (existing.status === "active" || existing.status === "removed")) throw denied();
    this.db.run(`INSERT INTO members VALUES (?,?,?,?,'invited',?)
      ON CONFLICT(project,name) DO UPDATE SET role=excluded.role,verifier=excluded.verifier,
      expires=excluded.expires,status='invited'`,
      actor.project, name, role, this.db.digest("invite", invite), this.now() + 86_400_000);
    this.db.audit(actor.project, actor.name, "invited", name, role);
    deliver?.(invite);
    return invite;
  }

  respond(invite: string, accept: boolean, deliver?: Deliver): string | null {
    return this.db.transaction(() => {
      if (!/^sci_[0-9a-f]{64}$/.test(invite)) throw denied();
      const member = this.db.one<Member>("SELECT * FROM members WHERE verifier=?", this.db.digest("invite", invite));
      if (!member || member.status !== "invited" || member.expires <= this.now()) throw denied();
      this.project(member.project);
      const token = "scm_" + randomHex(32);
      this.db.run("UPDATE members SET status=?,verifier=?,expires=0 WHERE project=? AND name=?",
        accept ? "active" : "declined", this.db.digest("member", token), member.project, member.name);
      this.db.audit(member.project, member.name, accept ? "joined" : "declined");
      if (accept) deliver?.(token);
      return accept ? token : null;
    });
  }

  members(actor: Actor) {
    this.assert(actor, ["owner"]);
    return this.db.rows<Pick<Member, "name" | "role" | "expires" | "status">>(
      "SELECT name,role,status,expires FROM members WHERE project=? ORDER BY name", actor.project);
  }

  updateProject(actor: Actor, daily: string | null): void {
    this.db.transaction(() => {
      const { project, name } = actor;
      if (daily === null) {
        this.assert(actor, ["owner"]);
        if (!this.db.gateway) throw denied();
        this.db.run("UPDATE projects SET archived=1 WHERE id=?", project);
        this.db.run("UPDATE tools SET revoked=? WHERE project=? AND revoked IS NULL", this.now(), project);
        this.db.run("DELETE FROM outbox WHERE project=?", project);
        this.db.run("DELETE FROM hooks WHERE project=?", project);
        this.db.audit(project, name, "archived");
      } else {
        this.assert(actor, ["owner", "finance"]);
        const ceiling = this.project(project).ceiling;
        readDecimal(daily, "daily", actor.role === "operator" ? MAX_I128 : BigInt(ceiling));
        this.db.run("UPDATE projects SET daily=?,ceiling=? WHERE id=?",
          daily, actor.role === "operator" ? daily : ceiling, project);
        this.db.audit(project, name, "budget_changed", daily);
      }
    });
  }

  remove(actor: Actor, name: string, transferTo?: string): void {
    this.db.transaction(() => {
      this.assert(actor, ["owner"]);
      const { project } = actor;
      const removed = this.#member(project, name);
      if (removed.status === "removed") throw denied();
      if (transferTo) {
        if (name === transferTo || this.#member(project, transferTo).status !== "active") throw denied();
        this.db.run("UPDATE members SET role='owner' WHERE project=? AND name=?", project, transferTo);
        this.db.audit(project, actor.name, "ownership_transferred", transferTo);
      }
      if (removed.status === "active" && removed.role === "owner" && !this.db.one(
        "SELECT 1 FROM members WHERE project=? AND name<>? AND status='active' AND role='owner'", project, name)) {
        throw new MarketError("last_owner", "Transfer ownership before removing the last owner.");
      }
      this.db.run("UPDATE members SET status='removed' WHERE project=? AND name=?", project, name);
      this.db.run("UPDATE tools SET revoked=? WHERE owner=? AND project=? AND revoked IS NULL", this.now(), name, project);
      this.db.audit(project, actor.name, "member_removed", name);
    });
  }

  #credential(id: string) {
    const secret = "sct_" + id + "_" + randomHex(32);
    return { secret, verifier: this.db.digest("inference", secret), suffix: secret.slice(-4) };
  }

  issue(actor: Actor, options: IssueOptions, deliver?: Deliver): { id: string; secret: string } {
    const { client } = options;
    const profile = readSelection(options.profile);
    readOneOf(client, "client", CLIENT_NAMES);
    checkClient(profile, client);
    const now = this.now();
    const label = projectName(options.label ?? client);
    const expiry = profile.expires_at_unix * 1000;
    const expires = readInteger(options.expires ?? expiry, "expires", now + 1, expiry);
    const daily = options.daily ?? profile.daily_budget_stroops;
    readDecimal(daily, "daily", BigInt(profile.daily_budget_stroops));
    const rpm = readInteger(options.rpm ?? 60, "rpm", 1, 10_000);
    const concurrent = readInteger(options.concurrent ?? 4, "concurrent", 1, 1_000);
    return this.db.transaction(() => {
      this.assert(actor, ["owner", "developer"]);
      const owner = options.owner ?? actor.name;
      if (actor.role === "developer" && actor.name !== owner) throw denied();
      if (owner !== "operator" || this.db.gateway) {
        const member = this.#member(actor.project, owner);
        if (member.status !== "active" || !["owner", "developer"].includes(member.role)) throw denied();
      } else if (actor.role !== "operator") throw denied();
      const id = randomHex(12);
      const { secret, verifier, suffix } = this.#credential(id);
      this.db.run(`INSERT INTO tools
        (id,project,owner,label,verifier,suffix,profile,client,daily,rpm,concurrent,expires,created)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, actor.project, owner, label, verifier, suffix, JSON.stringify(profile), client, daily, rpm, concurrent, expires, now);
      this.db.audit(actor.project, actor.name, "key_issued", id);
      deliver?.(secret);
      return { id, secret };
    });
  }

  list(actor: Actor): Tool[] {
    this.assert(actor, ["owner", "developer", "finance", "support", "analyst"], true);
    return this.db.rows<SavedTool>("SELECT * FROM tools WHERE project=? ORDER BY created DESC", actor.project)
      .filter((tool) => actor.role !== "developer" || tool.owner === actor.name).map(publicTool);
  }

  changeKey(actor: Actor, id: string, rotate: boolean, deliver?: Deliver): string | null {
    return this.db.transaction(() => {
      this.assert(actor, ["owner", "developer"]);
      const tool = this.db.one<SavedTool>("SELECT * FROM tools WHERE project=? AND id=?", actor.project, id);
      if (!tool || tool.revoked !== null || (actor.role === "developer" && tool.owner !== actor.name)) throw denied();
      if (!rotate) {
        this.db.run("UPDATE tools SET revoked=? WHERE id=?", this.now(), id);
        this.db.audit(actor.project, actor.name, "key_revoked", id);
        return null;
      }
      if (tool.expires <= this.now()) throw invalidKey();
      const { secret, verifier, suffix } = this.#credential(id);
      this.db.run("UPDATE tools SET verifier=?,suffix=?,generation=generation+1 WHERE id=?", verifier, suffix, id);
      this.db.audit(actor.project, actor.name, "key_rotated", id);
      deliver?.(secret);
      return secret;
    });
  }

  authenticate(secret: string, profile?: Selection): Principal {
    const parsed = /^sct_([0-9a-f]{24})_[0-9a-f]{64}$/.exec(secret);
    if (!parsed) throw invalidKey();
    const verifier = this.db.digest("inference", secret);
    const tool = this.#active(parsed[1], verifier);
    if (profile && canonicalHashHex(profile) !== canonicalHashHex(tool.profile)) throw invalidKey();
    return { tool, verifier };
  }

  /** Recheck after waiting for discovery, channel capacity or a signature. */
  recheck({ tool, verifier }: Principal): void {
    this.#active(tool.id, verifier);
  }

  #active(id: string, verifier: string): Tool {
    const row = this.db.one<SavedTool>("SELECT * FROM tools WHERE id=?", id);
    if (!row || !sameDigest(row.verifier, verifier) || row.revoked !== null || row.expires <= this.now()) {
      throw invalidKey();
    }
    this.project(row.project);
    if (this.db.gateway) {
      const owner = this.#member(row.project, row.owner);
      if (owner.status !== "active" || !["owner", "developer"].includes(owner.role)) throw invalidKey();
    }
    return publicTool(row);
  }
}
