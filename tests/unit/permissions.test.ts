import { describe, expect, it } from "vitest";
import {
  APP_ROLES,
  ASSIGNABLE_ROLES,
  PERMISSIONS,
  ROLE_PERMISSIONS,
  assertNotOwner,
  assertOwner,
  assertOwnerId,
  isOwner,
  isPermission,
} from "@guardian/permissions";
import { ConfigurationError, ForbiddenError } from "@guardian/shared";

const OWNER = "111111111111111111";
const OTHER = "222222222222222222";

describe("owner identity", () => {
  it("compares only the Discord user ID", () => {
    expect(isOwner(OWNER, OWNER)).toBe(true);
    expect(isOwner(OTHER, OWNER)).toBe(false);
  });

  it("rejects usernames, display names and malformed IDs", () => {
    expect(isOwner("owner#0001", OWNER)).toBe(false);
    expect(isOwner("Owner", OWNER)).toBe(false);
    expect(isOwner("12345", OWNER)).toBe(false);
    expect(isOwner("", OWNER)).toBe(false);
    expect(isOwner(OWNER, "not-a-snowflake")).toBe(false);
  });

  it("validates the configured owner ID", () => {
    expect(assertOwnerId(OWNER)).toBe(OWNER);
    expect(() => assertOwnerId(undefined)).toThrow(ConfigurationError);
    expect(() => assertOwnerId("")).toThrow(/refuses to start/);
    expect(() => assertOwnerId("abc")).toThrow(/Discord user ID/);
    expect(() => assertOwnerId("1234567890")).toThrow(ConfigurationError);
  });

  it("throws for non-owners", () => {
    expect(() => assertOwner(OWNER, OWNER)).not.toThrow();
    expect(() => assertOwner(OTHER, OWNER)).toThrow(ForbiddenError);
  });

  it("protects the owner from moderation", () => {
    expect(() => assertNotOwner(OWNER, OWNER, "banned")).toThrow(/cannot be banned/);
    expect(() => assertNotOwner(OTHER, OWNER, "banned")).not.toThrow();
  });
});

describe("role permissions", () => {
  it("gives the owner every permission", () => {
    expect(ROLE_PERMISSIONS.OWNER).toEqual(PERMISSIONS);
  });

  it("keeps owner-only permissions away from administrators", () => {
    for (const permission of ["owner.manage", "administrators.manage", "system.manage"] as const) {
      expect(ROLE_PERMISSIONS.ADMINISTRATOR).not.toContain(permission);
      expect(ROLE_PERMISSIONS.OWNER).toContain(permission);
    }
  });

  it("does not let support or members ban", () => {
    expect(ROLE_PERMISSIONS.SUPPORT).not.toContain("moderation.ban");
    expect(ROLE_PERMISSIONS.MEMBER).toEqual([]);
  });

  it("never exposes OWNER as an assignable role", () => {
    expect(ASSIGNABLE_ROLES).not.toContain("OWNER");
    expect(ASSIGNABLE_ROLES.length).toBe(APP_ROLES.length - 1);
  });

  it("only references known permissions", () => {
    for (const role of APP_ROLES) {
      for (const permission of ROLE_PERMISSIONS[role]) expect(isPermission(permission)).toBe(true);
    }
  });

  it("rejects unknown permission strings", () => {
    expect(isPermission("moderation.ban")).toBe(true);
    expect(isPermission("moderation.everything")).toBe(false);
    expect(isPermission(42)).toBe(false);
  });
});
