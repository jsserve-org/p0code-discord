/** Signs in to p0code's MCP endpoint: OAuth with PKCE and a loopback callback (RFC 8252). */
import * as crypto from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import type { Access } from "./p0code.ts";
import { type Fetch, isObject, UserError } from "./util.ts";

const READ = "orchestration:read";
const WRITE = "orchestration:operate";
const APPROVAL_TIME_MS = 5 * 60_000;

const random = () => crypto.randomBytes(32).toString("base64url");

const post = async (fetch: Fetch, url: string, body: string | URLSearchParams) => {
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: {
      "content-type":
        typeof body === "string" ? "application/json" : "application/x-www-form-urlencoded",
    },
    body: String(body),
  });
  if (!response.ok) throw new UserError(`p0code sign-in failed with HTTP ${response.status}.`);
  return response;
};

/** Ends the session on the server, so a copied token stops working too. */
export const revokeAccess = async (fetch: Fetch, origin: string, access: Access) => {
  await post(fetch, `${origin}/oauth/mcp/revoke`, new URLSearchParams({ token: access.token }));
};

export interface SignIn {
  /** Open it in a browser on this machine. */
  readonly url: string;
  readonly result: Promise<Access>;
  readonly cancel: () => void;
}

export const startSignIn = async (options: {
  readonly origin: string;
  readonly write: boolean;
  readonly fetch: Fetch;
}): Promise<SignIn> => {
  const { origin, fetch } = options;
  const scopes = options.write ? [READ, WRITE] : [READ];
  const verifier = random();
  const state = random();
  const result = Promise.withResolvers<Access>();

  // Both are set before the approval URL exists, so before any valid callback.
  let clientId = "";
  let redirectUri = "";

  const exchange = async (code: string): Promise<Access> => {
    const response = await post(
      fetch,
      `${origin}/oauth/mcp/token`,
      new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource: `${origin}/mcp`,
      }),
    );
    const token: unknown = await response.json();
    if (
      !isObject(token) ||
      typeof token.access_token !== "string" ||
      typeof token.expires_in !== "number" ||
      typeof token.scope !== "string"
    ) {
      throw new UserError("p0code sent an unexpected sign-in answer.");
    }
    const granted = token.scope.split(" ");
    const access: Access = {
      token: token.access_token,
      expiresAt: Date.now() + token.expires_in * 1000,
      write: granted.includes(WRITE),
    };
    // Full access carries extra scopes. Never keep more than was asked for.
    if (!granted.every((scope) => scopes.includes(scope))) {
      await revokeAccess(fetch, origin, access);
      throw new UserError("p0code granted more access than requested, so it was given back.");
    }
    return access;
  };

  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const params = url.searchParams;
    const answer = (status: number, text: string) =>
      response
        .writeHead(status, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
          connection: "close",
        })
        .end(text);
    // Any local page can call this port, so an unknown state changes nothing.
    if (
      request.method !== "GET" ||
      url.pathname !== "/callback" ||
      params.get("state") !== state ||
      params.get("iss") !== origin
    ) {
      answer(400, "This is not the sign-in p0code-discord is waiting for.");
      return;
    }
    const code = params.get("code");
    const done =
      code === null
        ? Promise.reject(new UserError("The p0code sign-in was declined."))
        : exchange(code);
    done.then(
      (access) => {
        answer(200, "Connected. You can close this tab.");
        result.resolve(access);
      },
      (error) => {
        answer(400, "Not connected. Run the connect action again.");
        result.reject(error);
      },
    );
    server.close();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  redirectUri = `http://127.0.0.1:${(server.address() as AddressInfo).port}/callback`;
  const cancel = () => {
    result.reject(new UserError("The p0code sign-in was cancelled."));
    server.close();
  };
  const timer = setTimeout(cancel, APPROVAL_TIME_MS);
  // The caller may only look at the result later.
  result.promise.catch(() => {}).finally(() => clearTimeout(timer));

  try {
    const response = await post(
      fetch,
      `${origin}/oauth/mcp/register`,
      JSON.stringify({
        client_name: "Discord control plugin",
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
    );
    const client: unknown = await response.json();
    if (!isObject(client) || typeof client.client_id !== "string") {
      throw new UserError("p0code sent an unexpected sign-in answer.");
    }
    clientId = client.client_id;
  } catch (error) {
    cancel();
    throw error;
  }

  const url = new URL(`${origin}/oauth/mcp/authorize`);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: crypto.createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state,
    scope: scopes.join(" "),
    resource: `${origin}/mcp`,
  }).toString();
  return { url: url.href, result: result.promise, cancel };
};
