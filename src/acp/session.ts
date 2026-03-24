/**
 * Per-user ACP session manager for the REST API server.
 *
 * Each API caller (identified by the OpenAI `user` field, or "default") gets
 * their own persistent Copilot agent subprocess + ACP session, enabling
 * multi-turn conversations with context preserved between requests.
 *
 * Session reset policy:
 *   - The agent process died
 *   - The messages array shrank (client started a new conversation)
 *   - The system prompt changed
 */

import type * as acp from "@agentclientprotocol/sdk";
import { RestAcpClient } from "./client.js";
import { spawnAgent, killAgent, resetAgentSession, type AgentProcessInfo } from "./agent-manager.js";
import type { ChatMessage } from "../openai/types.js";
import { messagesToAcpPrompt, extractSystemPrompt } from "../openai/adapter.js";

interface ConversationSession {
  client: RestAcpClient;
  agentInfo: AgentProcessInfo;
  /** How many messages from the OpenAI `messages` array we have already sent. */
  processedMessageCount: number;
  /** System prompt active in this session (to detect changes). */
  systemPrompt: string | null;
  lastActivity: number;
  createdAt: number;
}

export interface SessionManagerOpts {
  agentCommand: string;
  agentArgs: string[];
  agentCwd: string;
  agentEnv?: Record<string, string>;
  idleTimeoutMs: number;
  maxSessions: number;
  log: (msg: string) => void;
}

export class SessionManager {
  private sessions = new Map<string, ConversationSession>();
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private opts: SessionManagerOpts;

  constructor(opts: SessionManagerOpts) {
    this.opts = opts;
  }

  start(): void {
    this.cleanupTimer = setInterval(() => this.cleanupIdleSessions(), 2 * 60_000);
    this.cleanupTimer.unref();
  }

  async stop(): Promise<void> {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    for (const [key, session] of this.sessions) {
      this.opts.log(`Stopping session for ${key}`);
      killAgent(session.agentInfo.process);
    }
    this.sessions.clear();
  }

  /**
   * Send `messages` to the agent for `sessionKey` and return the reply.
   *
   * Only messages not yet seen by this session are forwarded; the rest are
   * silently skipped because the agent already has that context.
   *
   * @param onChunk - Optional streaming callback; each text chunk is passed as
   *                  it arrives from the agent (for SSE streaming responses).
   */
  async sendPrompt(
    sessionKey: string,
    messages: ChatMessage[],
    onChunk?: (text: string) => void,
  ): Promise<{ text: string; stopReason: string }> {
    const systemPrompt = extractSystemPrompt(messages);
    let session = this.sessions.get(sessionKey);

    if (session) {
      const agentDied =
        session.agentInfo.process.killed || session.agentInfo.process.exitCode !== null;

      if (agentDied) {
        // Process is gone — discard entirely and spawn fresh.
        this.opts.log(`[${sessionKey}] Agent process died, spawning new one`);
        this.sessions.delete(sessionKey);
        session = undefined;
      } else {
        // Is this a new independent conversation (not a continuation)?
        // A continuation always has MORE messages than we have processed.
        // Same-length or shorter → new conversation; reset the ACP session
        // WITHOUT killing the process (cheap vs. full respawn).
        const conversationReset = messages.length <= session.processedMessageCount;
        const systemChanged =
          session.processedMessageCount > 0 && systemPrompt !== session.systemPrompt;

        if (conversationReset || systemChanged) {
          this.opts.log(
            `[${sessionKey}] New conversation detected (reset=${conversationReset}, sysChanged=${systemChanged}), resetting ACP session`,
          );
          try {
            session.agentInfo = await resetAgentSession(
              session.agentInfo,
              this.opts.agentCwd,
              (msg) => this.opts.log(`[${sessionKey}] ${msg}`),
            );
          } catch (err) {
            // If session reset fails, fall back to full respawn.
            this.opts.log(`[${sessionKey}] Session reset failed (${String(err)}), spawning new agent`);
            killAgent(session.agentInfo.process);
            this.sessions.delete(sessionKey);
            session = undefined;
          }
          if (session) {
            session.processedMessageCount = 0;
            session.systemPrompt = null;
          }
        }
      }
    }

    if (!session) {
      if (this.sessions.size >= this.opts.maxSessions) {
        this.evictOldest();
      }
      session = await this.createSession(sessionKey);
      this.sessions.set(sessionKey, session);
    }

    session.lastActivity = Date.now();

    // Determine which messages are new for this session
    const newMessages = messages.slice(session.processedMessageCount);
    if (newMessages.length === 0) {
      return { text: "", stopReason: "stop" };
    }

    const prompt = messagesToAcpPrompt(newMessages);

    session.client.flush(); // discard any leftover chunks
    if (onChunk) {
      session.client.setChunkCallback(onChunk);
    }

    try {
      const result = await session.agentInfo.connection.prompt({
        sessionId: session.agentInfo.sessionId,
        prompt,
      });

      let text = session.client.flush();

      if (result.stopReason === "cancelled") {
        text += "\n[cancelled]";
      } else if (result.stopReason === "refusal") {
        text += "\n[agent refused]";
      }

      // Commit progress
      session.processedMessageCount = messages.length;
      session.systemPrompt = systemPrompt;

      this.opts.log(
        `[${sessionKey}] Done (stopReason=${result.stopReason}, replyLen=${text.length})`,
      );
      return { text, stopReason: result.stopReason };
    } finally {
      session.client.clearChunkCallback();
    }
  }

  get activeCount(): number {
    return this.sessions.size;
  }

  private async createSession(sessionKey: string): Promise<ConversationSession> {
    this.opts.log(`Creating new session for ${sessionKey}`);

    const client = new RestAcpClient({
      log: (msg) => this.opts.log(`[${sessionKey}] ${msg}`),
    });

    const agentInfo = await spawnAgent({
      command: this.opts.agentCommand,
      args: this.opts.agentArgs,
      cwd: this.opts.agentCwd,
      env: this.opts.agentEnv,
      client,
      log: (msg) => this.opts.log(`[${sessionKey}] ${msg}`),
    });

    agentInfo.process.on("exit", () => {
      const s = this.sessions.get(sessionKey);
      if (s && s.agentInfo.process === agentInfo.process) {
        this.opts.log(`Agent for ${sessionKey} exited, removing session`);
        this.sessions.delete(sessionKey);
      }
    });

    return {
      client,
      agentInfo,
      processedMessageCount: 0,
      systemPrompt: null,
      lastActivity: Date.now(),
      createdAt: Date.now(),
    };
  }

  private cleanupIdleSessions(): void {
    const now = Date.now();
    for (const [key, session] of this.sessions) {
      if (now - session.lastActivity > this.opts.idleTimeoutMs) {
        this.opts.log(`Cleaning up idle session: ${key}`);
        killAgent(session.agentInfo.process);
        this.sessions.delete(key);
      }
    }
  }

  private evictOldest(): void {
    let oldest: [string, ConversationSession] | null = null;
    for (const entry of this.sessions) {
      if (!oldest || entry[1].lastActivity < oldest[1].lastActivity) {
        oldest = entry;
      }
    }
    if (oldest) {
      this.opts.log(`Evicting oldest session: ${oldest[0]}`);
      killAgent(oldest[1].agentInfo.process);
      this.sessions.delete(oldest[0]);
    }
  }
}
