import { test, expect } from "bun:test";
import { isOrgSlug, parseAllowedOrgs } from "./allowed-orgs";

test("parseAllowedOrgs trims, deduplicates, and treats unset as unscoped", () => {
  expect(parseAllowedOrgs(undefined)).toEqual([]);
  expect(parseAllowedOrgs("")).toEqual([]);
  expect(parseAllowedOrgs("   ")).toEqual([]);
  expect(parseAllowedOrgs("  acme, @ACME, beta-org ")).toEqual([
    "acme",
    "beta-org",
  ]);
});

test("parseAllowedOrgs throws instead of widening scope on a bad value", () => {
  // No valid org must not collapse to unscoped.
  expect(() => parseAllowedOrgs(", ,")).toThrow(/names no GitHub org/);
  expect(() => parseAllowedOrgs("bad/org")).toThrow(/not a GitHub org name/);
  // One typo among valid orgs is also refused, not dropped.
  expect(() => parseAllowedOrgs("acme, bad/org")).toThrow(
    /"bad\/org" is not a GitHub org name/
  );
  expect(isOrgSlug("acme")).toBe(true);
  expect(isOrgSlug("-acme")).toBe(false);
  expect(isOrgSlug(3)).toBe(false);
});
