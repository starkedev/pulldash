// ============================================================================
// PULLDASH_ORGS parsing (server) and org slug validation (shared)
// ============================================================================
// Lives under src/api so the server never imports from the browser layer.
// Pure: no server-only imports, so the browser can use `isOrgSlug` too.

/** GitHub org/owner slug: alphanumeric start, then up to 38 of [A-Za-z0-9-]. */
const ORG_SLUG = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/;

export function isOrgSlug(value: unknown): value is string {
  return typeof value === "string" && ORG_SLUG.test(value);
}

/**
 * Parse PULLDASH_ORGS, a comma/whitespace-separated list of org names (a
 * leading `@` is allowed), into slugs deduplicated case-insensitively.
 * Unset or blank means unscoped (`[]`). Any entry that isn't an org slug
 * throws: dropping it, or collapsing to unscoped when none are valid, would
 * silently widen a deployment meant to be scoped.
 */
export function parseAllowedOrgs(raw: string | null | undefined): string[] {
  if (!raw || raw.trim() === "") return [];
  const seen = new Set<string>();
  const result: string[] = [];

  for (const part of raw.split(/[,\s]+/)) {
    if (!part) continue;
    const cleaned = part.replace(/^@/, "");
    if (!isOrgSlug(cleaned)) {
      throw new Error(
        `PULLDASH_ORGS: ${JSON.stringify(part)} is not a GitHub org name`
      );
    }
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
  }

  if (result.length === 0) {
    throw new Error(
      `PULLDASH_ORGS: ${JSON.stringify(raw)} names no GitHub org; unset it to run unscoped`
    );
  }
  return result;
}
