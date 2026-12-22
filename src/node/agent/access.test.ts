import { test, expect } from "bun:test";
import { generateKeyPair, SignJWT } from "jose";
import { accessVerifier } from "./access";
test("only signed, current Access assertions for this app and operator pass", async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const issuer = "https://team.cloudflareaccess.com";
  const verify = accessVerifier(
    issuer,
    "aud",
    ["me@example.org", "second@example.org"],
    async () => publicKey
  );
  const sign = (
    email = "me@example.org",
    aud = "aud",
    expiry = "1h",
    key = privateKey
  ) =>
    new SignJWT({ email, type: "app" })
      .setProtectedHeader({ alg: "RS256" })
      .setSubject("user")
      .setAudience(aud)
      .setIssuer(issuer)
      .setExpirationTime(expiry)
      .sign(key);
  expect(await verify(await sign())).toBe(true);
  expect(await verify(await sign("second@example.org"))).toBe(true);
  for (const jwt of [
    "",
    await sign("other@example.org"),
    await sign(undefined, "other"),
    await sign(undefined, undefined, "-1h"),
    await sign(
      undefined,
      undefined,
      undefined,
      (await generateKeyPair("RS256")).privateKey
    ),
  ])
    expect(await verify(jwt)).toBe(false);
});
