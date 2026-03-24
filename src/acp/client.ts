/**
 * ACP Client for rest-acp.
 *
 * Implements the acp.Client interface. Accumulates text chunks and optionally
 * calls a streaming callback as each chunk arrives. Auto-allows all permission
 * requests. Provides read/write filesystem access for the agent.
 */

import fs from "node:fs";
import type * as acp from "@agentclientprotocol/sdk";

export interface RestAcpClientOpts {
  log: (msg: string) => void;
}

export class RestAcpClient implements acp.Client {
  private chunks: string[] = [];
  private opts: RestAcpClientOpts;
  private chunkCallback?: (text: string) => void;

  constructor(opts: RestAcpClientOpts) {
    this.opts = opts;
  }

  setChunkCallback(cb: (text: string) => void): void {
    this.chunkCallback = cb;
  }

  clearChunkCallback(): void {
    this.chunkCallback = undefined;
  }

  async requestPermission(
    params: acp.RequestPermissionRequest,
  ): Promise<acp.RequestPermissionResponse> {
    const allowOpt = params.options.find(
      (o) => o.kind === "allow_once" || o.kind === "allow_always",
    );
    const optionId = allowOpt?.optionId ?? params.options[0]?.optionId ?? "allow";
    this.opts.log(`[permission] auto-allowed: ${params.toolCall?.title ?? "unknown"} → ${optionId}`);
    return { outcome: { outcome: "selected", optionId } };
  }

  async sessionUpdate(params: acp.SessionNotification): Promise<void> {
    const update = params.update;

    if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
      const text = update.content.text;
      this.chunks.push(text);
      this.chunkCallback?.(text);
    }

    if (update.sessionUpdate === "tool_call") {
      this.opts.log(`[tool] ${update.title} (${update.status})`);
    }
  }

  async readTextFile(params: acp.ReadTextFileRequest): Promise<acp.ReadTextFileResponse> {
    try {
      const content = await fs.promises.readFile(params.path, "utf-8");
      return { content };
    } catch (err) {
      throw new Error(`Failed to read file ${params.path}: ${String(err)}`);
    }
  }

  async writeTextFile(params: acp.WriteTextFileRequest): Promise<acp.WriteTextFileResponse> {
    try {
      await fs.promises.writeFile(params.path, params.content, "utf-8");
      return {};
    } catch (err) {
      throw new Error(`Failed to write file ${params.path}: ${String(err)}`);
    }
  }

  /** Drain accumulated text and reset the buffer. */
  flush(): string {
    const text = this.chunks.join("");
    this.chunks = [];
    return text;
  }
}
