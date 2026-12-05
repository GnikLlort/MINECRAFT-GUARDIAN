import { describe, expect, it } from "vitest";
import { getTenantScope, runWithPlatformScope, runWithTenant } from "@guardian/database";

describe("platform-scoped tenant context", () => {
  it("binds the authenticated platform actor when reading one tenant inside platform scope", async () => {
    await runWithTenant(
      {
        tenantId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        actor: {
          id: "100000000000000001",
          sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          type: "discord",
          purpose: "user",
        },
      },
      async () => {
        const result = await runWithPlatformScope(() =>
          runWithTenant(
            {
              tenantId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
              actor: {
                id: "100000000000000001",
                sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
                type: "platform",
                purpose: "platform",
              },
            },
            () => getTenantScope(),
          ),
        );

        expect(result).toMatchObject({
          tenantId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
          platform: false,
          actor: {
            id: "100000000000000001",
            sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            type: "platform",
            purpose: "platform",
          },
        });
      },
    );
  });

  it("does not allow an ordinary tenant scope to replace its authenticated actor", () => {
    const result = runWithTenant(
      {
        tenantId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        actor: { id: "user-a", type: "discord", purpose: "user" },
      },
      () =>
        runWithTenant(
          {
            tenantId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            actor: { id: "user-b", type: "platform", purpose: "platform" },
          },
          () => getTenantScope(),
        ),
    );
    expect(result?.actor).toEqual({ id: "user-a", type: "discord", purpose: "user" });
  });
});
