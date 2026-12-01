import { describe, expect, it } from "vitest";
import type { Env } from "../env";
import { hashPassword } from "../lib/password";
import type { ShareMetadata } from "../lib/share-store";
import app, { resolveMcpManageToken } from "./mcp";

type RpcResponse = {
  result?: {
    content?: Array<{ text?: string }>;
    isError?: boolean;
    instructions?: string;
    tools?: Array<{
      name: string;
      inputSchema: { required?: string[]; properties: Record<string, unknown> };
    }>;
    manageToken?: Record<string, string>;
  };
  error?: { code: number; message: string };
};

function shareMeta(id: string, manageTokenHash: string): ShareMetadata {
  return {
    id,
    type: "file",
    filename: "content.md",
    contentType: "text/plain",
    size: 4,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    manageTokenHash,
    passwordHash: null,
    viewProtected: false,
    protocol: 3,
  };
}

/** Minimal in-memory R2 + rate-limiter stubs for route-level MCP tests. */
function fakeEnv(meta?: ShareMetadata): { env: Env; store: Map<string, string> } {
  const store = new Map<string, string>();
  if (meta) store.set(`shares/${meta.id}/metadata.json`, JSON.stringify(meta));
  const bucket = {
    get: async (key: string) => {
      const body = store.get(key);
      if (body == null) return null;
      return {
        json: async () => JSON.parse(body),
        text: async () => body,
      };
    },
    put: async (key: string, value: string) => {
      store.set(key, value);
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async ({ prefix }: { prefix: string }) => ({
      objects: [...store.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((key) => ({ key })),
      truncated: false,
      cursor: undefined,
    }),
  };
  const env = {
    R2_BUCKET: bucket,
    RATE_LIMITER: {
      idFromName: () => "id",
      get: () => ({
        fetch: async () =>
          new Response(
            JSON.stringify({
              allowed: true,
              remaining: 10,
              resetAt: 0,
              limit: 10,
            }),
          ),
      }),
    },
    ALLOWED_ORIGINS: "https://mdviewer.zamdev.dev",
  } as unknown as Env;
  return { env, store };
}

async function rpc(
  env: Env,
  method: string,
  params: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<RpcResponse> {
  const res = await app.request(
    "https://api.example.test/mcp",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    },
    env,
  );
  return (await res.json()) as RpcResponse;
}

function call(
  env: Env,
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return rpc(env, "tools/call", { name, arguments: args }, headers);
}

function toolText(res: RpcResponse): string {
  return String(res.result?.content?.[0]?.text ?? "");
}

describe("resolveMcpManageToken", () => {
  const request = (headers: Record<string, string>) =>
    new Request("https://api.example.test/mcp", { headers });

  it("uses the per-call argument first", () => {
    expect(
      resolveMcpManageToken(
        { manageToken: "from-arg" },
        request({ Authorization: "Bearer from-header" }),
      ),
    ).toBe("from-arg");
  });

  it("falls back to Bearer then X-Share-Manage-Token", () => {
    expect(
      resolveMcpManageToken({}, request({ Authorization: "Bearer from-bearer" })),
    ).toBe("from-bearer");
    expect(
      resolveMcpManageToken(
        {},
        request({ "X-Share-Manage-Token": "from-header" }),
      ),
    ).toBe("from-header");
    expect(resolveMcpManageToken({}, request({}))).toBe("");
  });

  it("treats an empty argument as absent", () => {
    expect(
      resolveMcpManageToken(
        { manageToken: "" },
        request({ "X-Share-Manage-Token": "from-header" }),
      ),
    ).toBe("from-header");
  });
});

describe("MCP discovery", () => {
  it("teaches the agent how to configure the token on initialize", async () => {
    const { env } = fakeEnv();
    const res = await rpc(env, "initialize", { protocolVersion: "2025-06-18" });
    expect(res.result?.instructions).toContain(
      "Authorization: Bearer <manageToken>",
    );
    expect(res.result?.instructions).toContain("Settings → Manage token");
  });

  it("no longer marks manageToken as required in mutating tool schemas", async () => {
    const { env } = fakeEnv();
    const res = await rpc(env, "tools/list", {});
    const mutating = (res.result?.tools ?? []).filter((t) =>
      ["upload_share", "update_share", "delete_share"].includes(t.name),
    );
    expect(mutating).toHaveLength(3);
    for (const tool of mutating) {
      expect(tool.inputSchema.required).not.toContain("manageToken");
      expect(
        (tool.inputSchema.properties.manageToken as { description?: string })
          .description,
      ).toContain("Authorization: Bearer");
    }
  });

  it("exposes the header hint on GET /mcp discovery", async () => {
    const { env } = fakeEnv();
    const res = await app.request(
      "https://api.example.test/mcp",
      {},
      env,
    );
    const json = (await res.json()) as {
      manageToken: Record<string, string>;
    };
    expect(json.manageToken.header).toContain("Authorization: Bearer");
    expect(json.manageToken.source).toContain("Settings → Manage token");
  });
});

describe("MCP manage auth", () => {
  const id = "a".repeat(32);
  const token = "agent-secret";

  it("updates with only the header token set once in the client", async () => {
    const { env, store } = fakeEnv(shareMeta(id, await hashPassword(token)));
    const res = await call(
      env,
      "update_share",
      { id, content: "# new" },
      { Authorization: `Bearer ${token}` },
    );
    expect(res.result?.isError).not.toBe(true);
    expect(JSON.parse(toolText(res))).toMatchObject({ id, size: 5 });
    expect(store.get(`shares/${id}/files/content.md`)).toBe("# new");
  });

  it("prefers a per-call argument over a stale header", async () => {
    const { env } = fakeEnv(shareMeta(id, await hashPassword(token)));
    const res = await call(
      env,
      "update_share",
      { id, content: "# arg wins", manageToken: token },
      { Authorization: "Bearer stale-header" },
    );
    expect(res.result?.isError).not.toBe(true);
    expect(JSON.parse(toolText(res))).toMatchObject({ id });
  });

  it("deletes with only the X-Share-Manage-Token header", async () => {
    const { env, store } = fakeEnv(shareMeta(id, await hashPassword(token)));
    const res = await call(
      env,
      "delete_share",
      { id },
      { "X-Share-Manage-Token": token },
    );
    expect(res.result?.isError).not.toBe(true);
    expect(JSON.parse(toolText(res))).toEqual({ ok: true, id });
    expect(store.has(`shares/${id}/metadata.json`)).toBe(false);
  });

  it("returns setup guidance when no token is provided", async () => {
    const { env } = fakeEnv(shareMeta(id, await hashPassword(token)));
    const res = await call(env, "update_share", { id, content: "# nope" });
    expect(res.result?.isError).toBe(true);
    const text = toolText(res);
    expect(text).toContain("manageToken required");
    expect(text).toContain('"headers": { "Authorization": "Bearer <manageToken>" }');
    expect(text).toContain("Settings → Manage token");
  });

  it("returns setup guidance when the header token is wrong", async () => {
    const { env } = fakeEnv(shareMeta(id, await hashPassword(token)));
    const res = await call(
      env,
      "delete_share",
      { id },
      { Authorization: "Bearer wrong" },
    );
    expect(res.result?.isError).toBe(true);
    const text = toolText(res);
    expect(text).toContain("invalid manage token");
    expect(text).toContain("X-Share-Manage-Token");
  });

  it("does not accept the view password as a manage token", async () => {
    const { env } = fakeEnv(shareMeta(id, await hashPassword(token)));
    const res = await call(
      env,
      "delete_share",
      { id },
      { "X-Share-Password": "view-only" },
    );
    expect(res.result?.isError).toBe(true);
    expect(toolText(res)).toContain("manageToken required");
  });
});
