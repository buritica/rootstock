// Skills over MCP (SEP-2640, the `io.modelcontextprotocol/skills`
// extension), served by `createMcpService`'s `skills` option. One catalog is
// built at startup from layers of skill folders (rootstock's own, the app's),
// and attached to each request's server when the caller may read skills.

import type { McpServer } from "@modelcontextprotocol/server";
import type { SkillCatalog, SkillFiles } from "@modelcontextprotocol/server/ext/skills";
import { SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { configError } from "./errors.ts";
import {
  type Caller,
  canReadResource,
  type LogEvent,
  resourceScope,
  type ToolScopes,
} from "./types.ts";

export type { SkillFiles } from "@modelcontextprotocol/server/ext/skills";
export { memorySkillFiles } from "@modelcontextprotocol/server/ext/skills";

/** A catalog ready for `createMcpService({ skills })`: build it with `loadServeSkills`. */
export interface ServeSkills {
  readonly catalog: SkillCatalog;
  /** The URI every skill file is served under (`skill://`, or `skill://<prefix>/`). */
  readonly baseUri: string;
}

export interface SkillOptions {
  /**
   * Skills over MCP (SEP-2640), from `loadServeSkills`: attached to each
   * request's server, before `registerTools`, when the caller holds the scope
   * `toolScopes.resources` gives the catalog's base URI. Absent: none (0.33.0).
   */
  skills?: ServeSkills;
}

export interface ServeSkillsOptions {
  /** Every warning the SDK raises while building or serving skills, as `serve.skill_warning`. */
  log: LogEvent;
  /** Organisational path segment: "acme" serves `skill://acme/<skill>/SKILL.md`. */
  prefix?: string;
  /** `ttlMs` for skills/list, skills/get and skill files (2026-07-28). Always `private`. Default 0. */
  ttlMs?: number;
}

/**
 * One `SkillFiles` over several layers of skill folders. Each layer is a
 * folder of skill folders; a skill folder name found in two layers is an
 * error when the catalog loads, never a silent override.
 */
export function mergeSkillFiles(layers: readonly SkillFiles[]): SkillFiles {
  if (layers.length === 1 && layers[0] !== undefined) return layers[0];
  let owners: Map<string, SkillFiles> | undefined;
  const ownerOf = async (top: string): Promise<SkillFiles> => {
    owners ??= await indexLayers();
    const owner = owners.get(top);
    if (owner === undefined) throw new Error(`no skill folder ${JSON.stringify(top)}`);
    return owner;
  };
  const indexLayers = async () => {
    const map = new Map<string, SkillFiles>();
    for (const layer of layers) {
      for (const entry of await layer.list("")) {
        // A file beside the skill folders (a README) is no skill: the first layer's is kept.
        if (entry.kind !== "directory" && map.has(entry.name)) continue;
        if (map.has(entry.name)) {
          throw configError(
            "mergeSkillFiles",
            `the skill folder ${JSON.stringify(entry.name)} is in two layers; rename one`,
          );
        }
        map.set(entry.name, layer);
      }
    }
    return map;
  };
  const split = (path: string) => {
    const at = path.indexOf("/");
    return at < 0 ? path : path.slice(0, at);
  };
  return {
    async list(dir) {
      if (dir === "") {
        // A walk starts here: re-index, so a reload sees each layer's current folders.
        owners = await indexLayers();
        const out = [];
        for (const layer of layers) {
          out.push(...(await layer.list("")).filter((e) => owners?.get(e.name) === layer));
        }
        return out;
      }
      return (await ownerOf(split(dir))).list(dir);
    },
    async read(path) {
      return (await ownerOf(split(path))).read(path);
    },
  };
}

/**
 * Loads the skills in `layers` into one catalog (strict: a skill that breaks
 * the Agent Skills rules fails the load). SDK warnings go to `o.log`, never
 * the console.
 */
export async function loadServeSkills(
  layers: readonly SkillFiles[],
  o: ServeSkillsOptions,
): Promise<ServeSkills> {
  if (layers.length === 0) throw configError("loadServeSkills", "layers must not be empty");
  if (typeof o?.log !== "function") throw configError("loadServeSkills", "log must be a function");
  const ttlMs = o.ttlMs ?? 0;
  if (!Number.isInteger(ttlMs) || ttlMs < 0)
    throw configError("loadServeSkills", "ttlMs must be an integer >= 0", ttlMs);
  const catalog = await SkillsExtension.load(mergeSkillFiles(layers), {
    strict: true,
    onWarning: (w) => {
      try {
        o.log("serve.skill_warning", { path: w.path, message: w.message });
      } catch {
        // A throwing logger loses its line, never the catalog.
      }
    },
    cacheHint: { ttlMs, cacheScope: "private" },
    ...(o.prefix === undefined ? {} : { prefix: o.prefix }),
  });
  const baseUri = o.prefix === undefined ? "skill://" : `skill://${o.prefix}/`;
  return Object.freeze({ catalog, baseUri });
}

/** Refuses skills nobody could read: no prefix of `toolScopes.resources` covers the catalog. */
export function checkSkills(o: SkillOptions & { toolScopes: ToolScopes }): void {
  if (o.skills === undefined || resourceScope(o.toolScopes, o.skills.baseUri) !== undefined) return;
  throw configError(
    "createMcpService",
    `skills needs a scope for ${JSON.stringify(o.skills.baseUri)} in toolScopes.resources`,
    Object.keys(o.toolScopes.resources ?? {}),
  );
}

/**
 * Attaches the catalog to one request's server when the caller may read it.
 * Before the app's own registrations: there is one skills extension per
 * server, and an app's registerResource must not take the skill:// template's
 * place.
 */
export function attachSkills(
  server: McpServer,
  o: SkillOptions & { toolScopes: ToolScopes },
  caller: Caller,
): void {
  if (o.skills !== undefined && canReadResource(o.toolScopes, caller, o.skills.baseUri))
    o.skills.catalog.attach(server);
}
