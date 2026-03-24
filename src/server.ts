/**
 * OpenAI-compatible HTTP server.
 *
 * Supported endpoints:
 *   GET  /v1/models
 *   POST /v1/chat/completions   (streaming and non-streaming)
 *
 * Authentication: optional Bearer token checked against config.apiKey.
 */

import http from "node:http";
import { randomUUID } from "node:crypto";
import type { RestAcpConfig } from "./config.js";
import { SessionManager } from "./acp/session.js";
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChatCompletionChunk,
  ModelsListResponse,
  OpenAIError,
} from "./openai/types.js";

const MODEL_ID = "copilot";

export class RestAcpServer {
  private config: RestAcpConfig;
  private sessionManager: SessionManager;
  private server: http.Server;
  private log: (msg: string) => void;

  constructor(config: RestAcpConfig, log?: (msg: string) => void) {
    this.config = config;
    this.log = log ?? ((msg: string) => console.log(`[rest-acp] ${msg}`));

    this.sessionManager = new SessionManager({
      agentCommand: config.agent.command,
      agentArgs: config.agent.args,
      agentCwd: config.agent.cwd,
      agentEnv: config.agent.env,
      idleTimeoutMs: config.session.idleTimeoutMs,
      maxSessions: config.session.maxSessions,
      log: this.log,
    });

    this.server = http.createServer((req, res) => this.dispatch(req, res));
  }

  start(): Promise<void> {
    return new Promise((resolve) => {
      this.sessionManager.start();
      this.server.listen(this.config.port, () => {
        this.log(`Listening on http://localhost:${this.config.port}`);
        this.log(`  GET  /v1/models`);
        this.log(`  POST /v1/chat/completions`);
        if (this.config.apiKey) {
          this.log(`  API key authentication enabled`);
        }
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    await this.sessionManager.stop();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  // ─── routing ───────────────────────────────────────────────────────────────

  private dispatch(req: http.IncomingMessage, res: http.ServerResponse): void {
    // CORS pre-flight
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    // API key authentication
    if (this.config.apiKey) {
      const auth = req.headers["authorization"] ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (token !== this.config.apiKey) {
        this.sendJson(res, 401, { error: { message: "Invalid API key", type: "invalid_api_key" } } satisfies OpenAIError);
        return;
      }
    }

    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;

    if (req.method === "GET" && pathname === "/v1/models") {
      this.handleModels(res);
      return;
    }

    if (req.method === "POST" && pathname === "/v1/chat/completions") {
      this.handleChatCompletions(req, res);
      return;
    }

    this.sendJson(res, 404, {
      error: { message: `Not found: ${req.method} ${pathname}`, type: "not_found" },
    } satisfies OpenAIError);
  }

  // ─── GET /v1/models ────────────────────────────────────────────────────────

  private handleModels(res: http.ServerResponse): void {
    const body: ModelsListResponse = {
      object: "list",
      data: [
        {
          id: MODEL_ID,
          object: "model",
          created: Math.floor(Date.now() / 1000),
          owned_by: "github",
        },
      ],
    };
    this.sendJson(res, 200, body);
  }

  // ─── POST /v1/chat/completions ─────────────────────────────────────────────

  private handleChatCompletions(req: http.IncomingMessage, res: http.ServerResponse): void {
    // Collect chunks as Buffers and decode once — prevents garbled multi-byte
    // UTF-8 sequences (e.g. Chinese) that can be split across TCP chunk boundaries.
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("error", () => {
      this.sendJson(res, 500, {
        error: { message: "Failed to read request body", type: "server_error" },
      } satisfies OpenAIError);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: ChatCompletionRequest;
      try {
        body = JSON.parse(raw) as ChatCompletionRequest;
      } catch {
        this.sendJson(res, 400, {
          error: { message: "Invalid JSON body", type: "invalid_request_error" },
        } satisfies OpenAIError);
        return;
      }

      if (!Array.isArray(body.messages) || body.messages.length === 0) {
        this.sendJson(res, 400, {
          error: { message: "`messages` must be a non-empty array", type: "invalid_request_error" },
        } satisfies OpenAIError);
        return;
      }

      const sessionKey = (body.user?.trim() || "default");

      if (body.stream) {
        this.streamCompletion(res, sessionKey, body);
      } else {
        this.nonStreamCompletion(res, sessionKey, body);
      }
    });
  }

  // ─── non-streaming response ────────────────────────────────────────────────

  private async nonStreamCompletion(
    res: http.ServerResponse,
    sessionKey: string,
    req: ChatCompletionRequest,
  ): Promise<void> {
    const id = newCompletionId();
    const model = req.model || MODEL_ID;

    try {
      const { text, stopReason } = await this.sessionManager.sendPrompt(
        sessionKey,
        req.messages,
      );

      const body: ChatCompletionResponse = {
        id,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: text },
            finish_reason: toFinishReason(stopReason),
          },
        ],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      };
      this.sendJson(res, 200, body);
    } catch (err) {
      this.log(`[${sessionKey}] Error: ${String(err)}`);
      this.sendJson(res, 500, {
        error: { message: String(err), type: "server_error" },
      } satisfies OpenAIError);
    }
  }

  // ─── streaming (SSE) response ──────────────────────────────────────────────

  private async streamCompletion(
    res: http.ServerResponse,
    sessionKey: string,
    req: ChatCompletionRequest,
  ): Promise<void> {
    const id = newCompletionId();
    const model = req.model || MODEL_ID;
    const created = Math.floor(Date.now() / 1000);

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });

    // First chunk: emit the assistant role
    writeSSE(res, {
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
    } satisfies ChatCompletionChunk);

    try {
      const { stopReason } = await this.sessionManager.sendPrompt(
        sessionKey,
        req.messages,
        (text) => {
          writeSSE(res, {
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
          } satisfies ChatCompletionChunk);
        },
      );

      // Final chunk: signal completion
      writeSSE(res, {
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: toFinishReason(stopReason) }],
      } satisfies ChatCompletionChunk);

      res.write("data: [DONE]\n\n");
      res.end();
    } catch (err) {
      this.log(`[${sessionKey}] Streaming error: ${String(err)}`);
      try {
        res.write(
          `data: ${JSON.stringify({ error: { message: String(err), type: "server_error" } })}\n\n`,
        );
        res.end();
      } catch {
        res.end();
      }
    }
  }

  // ─── helpers ───────────────────────────────────────────────────────────────

  private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    const json = JSON.stringify(body);
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(json);
  }
}

function newCompletionId(): string {
  return `chatcmpl-${randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

function toFinishReason(
  stopReason: string,
): "stop" | "length" | "content_filter" | null {
  if (stopReason === "max_tokens") return "length";
  if (stopReason === "content_filter") return "content_filter";
  return "stop";
}

function writeSSE(res: http.ServerResponse, chunk: ChatCompletionChunk): void {
  res.write(`data: ${JSON.stringify(chunk)}\n\n`);
}
