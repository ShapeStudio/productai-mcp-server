import "express-async-errors";
// Sentry must be imported (and init'd) BEFORE express to auto-instrument it.
import { log, sentryEnabled, setUserContext, captureError, Sentry } from "./observability.js";
import express, { type Request, type Response, type NextFunction } from "express";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { config } from "./config.js";
import { metadataRouter } from "./auth/metadata.js";
import { registerRouter } from "./auth/register.js";
import { authorizeRouter } from "./auth/authorize.js";
import { callbackRouter } from "./auth/callback.js";
import { tokenRouter } from "./auth/token.js";
import { requireBearer } from "./auth/middleware.js";
import { buildMcpServer } from "./mcp/server.js";
import { docsRouter } from "./docs.js";
import { installRouter } from "./install.js";

// Never crash the container on a stray rejection — log + capture + keep serving.
process.on("unhandledRejection", (reason) => {
  captureError(reason, { kind: "unhandledRejection" });
});
process.on("uncaughtException", (err) => {
  captureError(err, { kind: "uncaughtException" });
});

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));
app.use(express.urlencoded({ extended: true }));

const VERSION = "0.4.0-workflow-tools";
app.get("/healthz", (_req, res) => {
  res.json({ ok: true, name: "productai-mcp-server", version: VERSION });
});

// OpenAI Apps (ChatGPT) domain verification for the app submission
app.get("/.well-known/openai-apps-challenge", (_req, res) => {
  res.type("text/plain").send("nnqZvG4fxyTBqndV2iOxzexcKryS8LLrww0gJ-Qq67I");
});

// OAuth 2.1 surface
app.use(metadataRouter);
app.use(registerRouter);
app.use(authorizeRouter);
app.use(callbackRouter);
app.use(tokenRouter);

// Public docs + one-page install landing
app.use(docsRouter);
app.use(installRouter);
// Static brand assets (logo PNGs/SVG, favicon)
const assetsDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "assets");
app.use("/assets", express.static(assetsDir, { maxAge: "7d", immutable: false }));
// Root → docs (so people hitting https://mcp.productai.photo/ in a browser land somewhere useful)
app.get("/", (_req, res) => res.redirect(302, "/docs"));

// Active MCP sessions, keyed by Mcp-Session-Id, with the account that opened each.
// In memory: a deploy or restart ends them all.
const sessions = new Map<string, { transport: StreamableHTTPServerTransport; userId: string }>();

app.all("/mcp", requireBearer, async (req, res) => {
  const userId = req.mcpAuth!.sub;
  setUserContext(req.mcpAuth!);
  const sessionId = req.headers["mcp-session-id"] as string | undefined;

  // A session acts as the account that opened it, so nobody else's token may use it.
  const session = sessionId ? sessions.get(sessionId) : undefined;
  let transport = session?.userId === userId ? session.transport : undefined;

  if (!transport) {
    if (req.method !== "POST" || !isInitializeRequest(req.body)) {
      // Unknown session → 404: the MCP spec's signal to initialize again. With
      // 400 a client kept using the dead session after every deploy (SHA-674).
      res.status(sessionId ? 404 : 400).json({
        jsonrpc: "2.0",
        error: sessionId
          ? { code: -32001, message: "Session not found. Send an initialize request to start a new one." }
          : { code: -32000, message: "No active session. Send an initialize request first." },
        id: null,
      });
      return;
    }
    const newTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (sid) => {
        sessions.set(sid, { transport: newTransport, userId });
      },
    });
    newTransport.onclose = () => {
      if (newTransport.sessionId) sessions.delete(newTransport.sessionId);
    };
    const server = buildMcpServer(userId);
    await server.connect(newTransport);
    transport = newTransport;
  }

  // Cast away the SDK's stricter IncomingMessage.auth typing — our middleware
  // already verified the bearer and we pass userId via the MCP server closure.
  await transport.handleRequest(req as never, res, req.body);
});

// Sentry's express request handler is auto-installed via expressIntegration().
// Add its error handler before our own so it can capture errors first.
if (sentryEnabled) {
  Sentry.setupExpressErrorHandler(app);
}

// Top-level error handler — surfaces the error message instead of crashing.
app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
  const msg = err instanceof Error ? err.message : String(err);
  log.error({ err, method: req.method, path: req.path }, "request failed");
  if (res.headersSent) return;
  res.status(500).json({ error: "server_error", error_description: msg });
});

app.listen(config.port, () => {
  log.info({ port: config.port, publicUrl: config.publicUrl, sentry: sentryEnabled }, "productai-mcp listening");
});
