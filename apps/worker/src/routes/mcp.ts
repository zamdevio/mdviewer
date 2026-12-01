import { OpenAPIHono } from "@hono/zod-openapi";
import type { Env } from "../env";
import { checkFairUse } from "../lib/fair-use";
import {
  hashPassword,
  readManageToken,
  verifyPassword,
} from "../lib/password";
import {
  deleteSharePrefix,
  putShare,
  readMetadata,
  readShareContent,
  sanitizeShareFilename,
  toPublicMeta,
  type ShareMetadata,
} from "../lib/share-store";
import {
  clampTtlSeconds,
  expiresAtFromTtl,
  isExpired,
  TTL_DEFAULT_SECONDS,
} from "../lib/ttl";
import { mcpIcons } from "../lib/brand";
import { generateId, MAX_FILE_SIZE } from "../lib/content";

const app = new OpenAPIHono<{
  Bindings: Env;
  Variables: { corsOrigin: string; frontendOrigin: string };
}>();

type JsonRpcId = string | number | null;

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
};

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

const MANAGE_TOKEN_HINT =
  "Set the manage token once in your MCP client server config: " +
  '"headers": { "Authorization": "Bearer <manageToken>" } ' +
  "(or X-Share-Manage-Token). Get it from the MDViewer SPA → Settings → Manage token. " +
  "A per-call 'manageToken' argument also works.";

const MANAGE_TOOLS = new Set(["upload_share", "update_share", "delete_share"]);

/** Per-call argument wins; the header lets agents configure the secret once. */
export function resolveMcpManageToken(
  args: Record<string, unknown>,
  request: Request,
): string {
  const fromArg = String(args.manageToken || "");
  return fromArg || readManageToken(request) || "";
}

const TOOLS = [
  {
    name: "get_share",
    description:
      "Fetch shared markdown by id. Pass viewPassword when viewProtected (view only — not admin).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        viewPassword: {
          type: "string",
          description: "Required when viewProtected",
        },
        /** @deprecated use viewPassword */
        password: { type: "string" },
      },
      required: ["id"],
    },
  },
  {
    name: "get_share_meta",
    description: "Anonymous share metadata (no content, no secret hashes).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "upload_share",
    description:
      "Create a share (fair-use limited). Requires a manage token (per-call argument or MCP client header). Optional viewPassword + viewProtected / TTL.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string" },
        manageToken: {
          type: "string",
          description:
            "Optional if your MCP client sends Authorization: Bearer <manageToken> (or X-Share-Manage-Token) as a server header.",
        },
        viewPassword: { type: "string" },
        ttlSeconds: { type: "number" },
        viewProtected: { type: "boolean" },
        filename: { type: "string" },
        type: { type: "string", enum: ["file", "project"] },
      },
      required: ["content"],
    },
  },
  {
    name: "update_share",
    description:
      "Replace share content; keeps expiresAt. Requires a manage token (per-call argument or MCP client header).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        content: { type: "string" },
        manageToken: {
          type: "string",
          description:
            "Optional if your MCP client sends Authorization: Bearer <manageToken> (or X-Share-Manage-Token) as a server header.",
        },
        filename: { type: "string" },
      },
      required: ["id", "content"],
    },
  },
  {
    name: "delete_share",
    description:
      "Wipe shares/{id}/ prefix. Requires a manage token (per-call argument or MCP client header).",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        manageToken: {
          type: "string",
          description:
            "Optional if your MCP client sends Authorization: Bearer <manageToken> (or X-Share-Manage-Token) as a server header.",
        },
      },
      required: ["id"],
    },
  },
] as const;

function rpcResult(id: JsonRpcId | undefined, result: unknown) {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function rpcError(id: JsonRpcId | undefined, code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function toolText(text: string, isError = false) {
  return {
    content: [{ type: "text", text }],
    isError,
  };
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  env: Env,
  frontendOrigin: string,
  request: Request,
): Promise<{ content: Array<{ type: string; text: string }>; isError: boolean }> {
  switch (name) {
    case "get_share_meta": {
      const id = String(args.id || "");
      if (!id) return toolText("id required", true);
      const meta = await readMetadata(env.R2_BUCKET, id);
      if (!meta) return toolText("Not found", true);
      if (isExpired(meta.expiresAt)) {
        await deleteSharePrefix(env.R2_BUCKET, id);
        return toolText("Share expired", true);
      }
      return toolText(JSON.stringify(toPublicMeta(meta), null, 2));
    }
    case "get_share": {
      const id = String(args.id || "");
      const viewPassword =
        args.viewPassword != null
          ? String(args.viewPassword)
          : args.password != null
            ? String(args.password)
            : null;
      if (!id) return toolText("id required", true);
      const meta = await readMetadata(env.R2_BUCKET, id);
      if (!meta) return toolText("Not found", true);
      if (isExpired(meta.expiresAt)) {
        await deleteSharePrefix(env.R2_BUCKET, id);
        return toolText("Share expired", true);
      }
      if (meta.viewProtected) {
        if (
          !viewPassword ||
          !(await verifyPassword(viewPassword, meta.passwordHash))
        ) {
          return toolText("Unauthorized: view password required", true);
        }
      }
      const content = await readShareContent(env.R2_BUCKET, meta);
      if (content == null) return toolText("Content missing", true);
      return toolText(content);
    }
    case "upload_share": {
      const fair = await checkFairUse(env, request, frontendOrigin);
      if (!fair.allowed) {
        return toolText(
          `Rate limited until ${new Date(fair.resetAt).toISOString()}`,
          true,
        );
      }
      const content = String(args.content ?? "");
      const manageToken = resolveMcpManageToken(args, request);
      if (!content) return toolText("content required", true);
      if (!manageToken) {
        return toolText(`manageToken required. ${MANAGE_TOKEN_HINT}`, true);
      }
      const size = new Blob([content]).size;
      if (size > MAX_FILE_SIZE) return toolText("Content exceeds 5MB", true);
      const id = generateId();
      const createdAt = new Date().toISOString();
      const ttl = clampTtlSeconds(
        typeof args.ttlSeconds === "number"
          ? args.ttlSeconds
          : TTL_DEFAULT_SECONDS,
      );
      const expiresAt = expiresAtFromTtl(ttl);
      const manageTokenHash = await hashPassword(manageToken);
      const viewPassword =
        args.viewPassword != null ? String(args.viewPassword) : "";
      const passwordHash = viewPassword
        ? await hashPassword(viewPassword)
        : null;
      const viewProtected = Boolean(passwordHash) && Boolean(args.viewProtected);
      const filename = sanitizeShareFilename(
        args.filename != null ? String(args.filename) : "content.md",
      );
      const meta: ShareMetadata = {
        id,
        type: args.type === "project" ? "project" : "file",
        filename,
        contentType: "text/plain",
        size,
        createdAt,
        expiresAt,
        manageTokenHash,
        passwordHash,
        viewProtected,
        protocol: 3,
      };
      await putShare(env.R2_BUCKET, meta, content);
      const frontendShareUrl = new URL(frontendOrigin);
      frontendShareUrl.pathname = `/share/${encodeURIComponent(id)}`;
      frontendShareUrl.search = "";
      frontendShareUrl.hash = "";
      const contentUrl = new URL(request.url);
      contentUrl.pathname = `/share/${encodeURIComponent(id)}`;
      contentUrl.search = "";
      contentUrl.hash = "";
      return toolText(
        JSON.stringify(
          {
            id,
            frontendShareUrl: frontendShareUrl.toString(),
            contentUrl: contentUrl.toString(),
            expiresAt,
            hasPassword: Boolean(passwordHash),
            viewProtected,
            size,
            note: "SPA viewer and Worker raw content both use /share/:id (path).",
          },
          null,
          2,
        ),
      );
    }
    case "update_share": {
      const id = String(args.id || "");
      const manageToken = resolveMcpManageToken(args, request);
      const content = String(args.content ?? "");
      if (!id || !content) return toolText("id and content required", true);
      if (!manageToken) {
        return toolText(`manageToken required. ${MANAGE_TOKEN_HINT}`, true);
      }
      const meta = await readMetadata(env.R2_BUCKET, id);
      if (!meta || isExpired(meta.expiresAt)) {
        return toolText("Not found or expired", true);
      }
      if (!(await verifyPassword(manageToken, meta.manageTokenHash))) {
        return toolText(
          `Unauthorized: invalid manage token. ${MANAGE_TOKEN_HINT}`,
          true,
        );
      }
      const size = new Blob([content]).size;
      if (size > MAX_FILE_SIZE) return toolText("Content exceeds 5MB", true);
      const filename =
        args.filename != null
          ? sanitizeShareFilename(String(args.filename))
          : meta.filename;
      if (filename !== meta.filename) {
        await env.R2_BUCKET.delete(`shares/${id}/files/${meta.filename}`);
      }
      const next: ShareMetadata = { ...meta, filename, size };
      await putShare(env.R2_BUCKET, next, content);
      return toolText(
        JSON.stringify({ id, size, expiresAt: meta.expiresAt }, null, 2),
      );
    }
    case "delete_share": {
      const id = String(args.id || "");
      const manageToken = resolveMcpManageToken(args, request);
      if (!id) return toolText("id required", true);
      if (!manageToken) {
        return toolText(`manageToken required. ${MANAGE_TOKEN_HINT}`, true);
      }
      const meta = await readMetadata(env.R2_BUCKET, id);
      if (!meta) return toolText("Not found", true);
      if (!(await verifyPassword(manageToken, meta.manageTokenHash))) {
        return toolText(
          `Unauthorized: invalid manage token. ${MANAGE_TOKEN_HINT}`,
          true,
        );
      }
      await deleteSharePrefix(env.R2_BUCKET, id);
      return toolText(JSON.stringify({ ok: true, id }));
    }
    default:
      return toolText(`Unknown tool: ${name}`, true);
  }
}

app.post("/mcp", async (c) => {
  let body: JsonRpcRequest;
  try {
    body = (await c.req.json()) as JsonRpcRequest;
  } catch {
    return c.json(rpcError(null, -32700, "Parse error"), 400);
  }

  if (!body || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return c.json(rpcError(body?.id ?? null, -32600, "Invalid Request"), 400);
  }

  const id = body.id;
  const method = body.method;
  const frontendOrigin = c.get("frontendOrigin");

  // Synthetic request so fair-use always treats MCP as agent-shaped
  const fairUseHeaders = new Headers(c.req.raw.headers);
  if (!fairUseHeaders.get("X-MDViewer-Client")) {
    fairUseHeaders.set("X-MDViewer-Client", "mcp");
  }
  const fairUseRequest = new Request(c.req.url, {
    method: "POST",
    headers: fairUseHeaders,
  });

  if (method === "initialize") {
    const requested =
      typeof body.params?.protocolVersion === "string"
        ? body.params.protocolVersion
        : "";
    const protocolVersion = (PROTOCOL_VERSIONS as readonly string[]).includes(
      requested,
    )
      ? requested
      : "2025-03-26";
    const apiOrigin = new URL(c.req.url).origin;
    return c.json(
      rpcResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        instructions:
          "MDViewer share tools use a creator manage token. If your MCP client supports server headers, set Authorization: Bearer <manageToken> once in its config instead of passing manageToken on every call (X-Share-Manage-Token also works). Get it from the MDViewer SPA → Settings → Manage token. Never use the view password for manage operations.",
        serverInfo: {
          name: "mdviewer",
          title: "MDViewer",
          version: "2.0.0",
          // SEP-973 — clients that brand MCP UIs (Cursor may still fall back to generic)
          icons: mcpIcons(apiOrigin),
        },
      }),
    );
  }

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return c.body(null, 204);
  }

  if (method === "ping") {
    return c.json(rpcResult(id, {}));
  }

  if (method === "tools/list") {
    return c.json(rpcResult(id, { tools: TOOLS }));
  }

  if (method === "tools/call") {
    const name = String(
      (body.params as { name?: string } | undefined)?.name || "",
    );
    const args =
      ((body.params as { arguments?: Record<string, unknown> } | undefined)
        ?.arguments as Record<string, unknown>) || {};
    if (!name) {
      return c.json(rpcError(id, -32602, "Tool name required"), 400);
    }
    const callArgs = MANAGE_TOOLS.has(name)
      ? { ...args, manageToken: resolveMcpManageToken(args, c.req.raw) }
      : args;
    const result = await callTool(
      name,
      callArgs,
      c.env,
      frontendOrigin,
      fairUseRequest,
    );
    return c.json(rpcResult(id, result));
  }

  return c.json(rpcError(id, -32601, `Method not found: ${method}`), 404);
});

app.get("/mcp", (c) => {
  const apiOrigin = new URL(c.req.url).origin;
  const icons = mcpIcons(apiOrigin);
  c.header("Link", `<${apiOrigin}/favicon.svg>; rel="icon"; type="image/svg+xml"`);
  return c.json({
    name: "mdviewer",
    title: "MDViewer",
    transport: "streamable-http-jsonrpc",
    endpoint: "POST /mcp",
    tools: TOOLS.map((t) => t.name),
    icons,
    favicon: `${apiOrigin}/favicon.svg`,
    docs: "/llms-full.txt",
    manageToken: {
      header: "Authorization: Bearer <manageToken> (or X-Share-Manage-Token)",
      perCallArgument: "manageToken",
      source: "MDViewer SPA → Settings → Manage token",
    },
  });
});

export default app;
