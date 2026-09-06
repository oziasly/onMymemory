/**
 * User-level / project-level scoping (extension of PRD's flat memory model).
 *
 * Knowledge lives in two planes plus a legacy global plane:
 *
 * - User plane: node ids prefixed `user/` — cross-project personal knowledge
 *   (preferences, habits, durable facts about the user).
 * - Project plane: node ids prefixed `projects/<pid>/` — knowledge owned by
 *   one project (its specs, decisions, conventions). `projects/nexusmemory`
 *   is the hub node of that project.
 * - Legacy global plane: unprefixed ids (e.g. `decisions/x`, `traffic/y`) —
 *   created before scoping existed. They remain visible from every scope for
 *   backward compatibility and can be migrated later.
 *
 * Scoping is by id prefix only; cross-plane edges (e.g. a project node
 * connecting to a user node) are ordinary OKF edges and keep working.
 */

/** A concrete scope spec accepted by callers. */
export type ScopeSpec =
  | "user"
  | `project:${string}`;

export type ScopeType = "user" | "project";

export type Scope = {
  type: ScopeType;
  /** Present when type === "project". */
  projectId?: string;
};

/**
 * Canonicalize a raw project id into a single stable form.
 *
 * The project id is the uniqueness contract for the project plane, so every
 * spelling variant (`airpods-to-pocket3`, `AirPods Pocket3`, `airpods__to`)
 * must normalize to the same id. We use lowercase snake_case and collapse
 * repeated separators.
 */
export function canonicalProjectId(pid: string): string {
  const normalized = pid
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return normalized || pid.trim();
}

/** Parse a scope spec into its parts; throws on malformed specs. */
export function parseScope(spec: ScopeSpec): Scope {
  if (spec === "user") return { type: "user" };
  if (spec.startsWith("project:")) {
    const projectId = canonicalProjectId(spec.slice("project:".length));
    if (!projectId) throw new Error(`Invalid project scope: ${spec}`);
    return { type: "project", projectId };
  }
  throw new Error(`Unknown scope spec: ${spec}`);
}

/** The id prefix (or exact hub id) a node must carry to belong to `spec`. */
export function scopePrefix(spec: ScopeSpec): string {
  if (spec === "user") return "user/";
  return `projects/${parseScope(spec).projectId}/`;
}

/** Classify a node id into its plane, or null for legacy global nodes. */
export function scopeOf(nodeId: string): Scope | null {
  if (nodeId.startsWith("user/")) return { type: "user" };
  const projectPrefix = "projects/";
  if (nodeId.startsWith(projectPrefix)) {
    const rest = nodeId.slice(projectPrefix.length);
    if (!rest) return null;
    const slash = rest.indexOf("/");
    // "projects/<pid>" (no further slash) is the project's hub node itself.
    return {
      type: "project",
      projectId: canonicalProjectId(slash > 0 ? rest.slice(0, slash) : rest)
    };
  }
  return null;
}

/** The scope spec a node id belongs to, or undefined for legacy global nodes. */
export function scopeSpecOf(nodeId: string): ScopeSpec | undefined {
  const scope = scopeOf(nodeId);
  if (!scope) return undefined;
  return scope.type === "user" ? "user" : `project:${scope.projectId}`;
}

/**
 * Whether a node id belongs to the given scope. Legacy unprefixed ids are
 * global: they match every scope (backward compatibility). A node belongs to
 * at most one scoped plane (by prefix), so `user/x` never matches
 * `project:p`, and `projects/a/x` never matches `projects/b`.
 */
export function nodeInScope(scope: ScopeSpec | undefined, nodeId: string): boolean {
  if (scope === undefined) return true;
  const scoped = scopeOf(nodeId);
  if (!scoped) return true; // legacy global node: visible everywhere
  if (scope === "user") return scoped.type === "user";
  const parsed = parseScope(scope);
  return scoped.type === "project" && scoped.projectId === parsed.projectId;
}

/**
 * SQL fragment: keep rows whose id belongs to the scope (legacy global ids
 * included; a project's own hub id `projects/<pid>` included).
 *
 * A "legacy global" id is one carrying neither plane prefix
 * (`NOT LIKE 'projects/%' AND NOT LIKE 'user/%'`); each scoped branch unions
 * its own plane with those globals and excludes the other plane.
 */
export function scopeSql(scope: ScopeSpec | undefined, column = "id"): { clause: string; params: unknown[] } {
  if (scope === undefined) return { clause: "1 = 1", params: [] };
  if (scope === "user") {
    return {
      clause: `(${column} LIKE ? OR (${column} NOT LIKE ? AND ${column} NOT LIKE ?))`,
      params: ["user/%", "projects/%", "user/%"]
    };
  }
  const { projectId } = parseScope(scope);
  return {
    clause: `(${column} LIKE ? OR ${column} = ? OR (${column} NOT LIKE ? AND ${column} NOT LIKE ?))`,
    params: [`projects/${projectId}/%`, `projects/${projectId}`, "projects/%", "user/%"]
  };
}
