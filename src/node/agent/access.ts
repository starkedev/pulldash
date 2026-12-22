import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

export function accessVerifier(
  issuer: string,
  audience: string,
  emails: string[],
  keys?: JWTVerifyGetKey
) {
  if (
    !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer) ||
    !audience ||
    !emails.length ||
    emails.some((email) => !email.trim())
  )
    throw new Error("Invalid Cloudflare Access configuration");
  const resolve =
    keys ?? createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
  return async (token: string) => {
    try {
      const { payload } = await jwtVerify(token, resolve, {
        issuer,
        audience,
        algorithms: ["RS256"],
        requiredClaims: ["exp", "email", "sub"],
      });
      return (
        payload.type === "app" &&
        typeof payload.email === "string" &&
        emails.includes(payload.email)
      );
    } catch {
      return false;
    }
  };
}
