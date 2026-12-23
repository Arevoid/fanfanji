import assert from "node:assert/strict";
import { isAccessTokenAuthorized, timingSafeTokenEqual } from "../src/server/accessToken";
import { isSameOriginApiUrl } from "../src/utils/accessToken";

const headers = (values: Record<string, string>) => ({
  get: (name: string) => values[name.toLowerCase()] ?? null,
});

// Unset token keeps local/private deployments open.
assert.equal(isAccessTokenAuthorized(undefined, headers({})), true);
assert.equal(isAccessTokenAuthorized("", headers({})), true);
assert.equal(isAccessTokenAuthorized("  ", headers({})), true);

// Configured token requires a matching header.
assert.equal(isAccessTokenAuthorized("secret", headers({})), false);
assert.equal(isAccessTokenAuthorized("secret", headers({ "x-access-token": "wrong" })), false);
assert.equal(isAccessTokenAuthorized("secret", headers({ "x-access-token": "secret" })), true);
assert.equal(isAccessTokenAuthorized("secret", headers({ authorization: "Bearer secret" })), true);
assert.equal(isAccessTokenAuthorized("secret", headers({ authorization: "Bearer wrong" })), false);
assert.equal(isAccessTokenAuthorized("secret", headers({}), "secret"), true);
assert.equal(isAccessTokenAuthorized("secret", headers({}), "wrong"), false);

assert.equal(timingSafeTokenEqual("abc", "abc"), true);
assert.equal(timingSafeTokenEqual("abc", "abd"), false);
assert.equal(timingSafeTokenEqual("abc", "abcd"), false);
assert.equal(timingSafeTokenEqual("", ""), true);

// The client only attaches the token to same-origin /api requests.
assert.equal(isSameOriginApiUrl("/api/chat"), true);
assert.equal(isSameOriginApiUrl("/api/music/netease/account"), true);
assert.equal(isSameOriginApiUrl("https://provider.example/api/chat"), false);
assert.equal(isSameOriginApiUrl("/assets/index.js"), false);

console.log("accessTokenAuth tests passed");
