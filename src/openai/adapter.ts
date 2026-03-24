/**
 * Adapter: convert OpenAI chat messages to ACP ContentBlock[].
 */

import type * as acp from "@agentclientprotocol/sdk";
import type { ChatMessage } from "./types.js";

/**
 * Convert a slice of OpenAI chat messages to ACP ContentBlock[].
 *
 * If there's a single user message, it is sent as-is.
 * For multi-message slices (e.g. initial history), the full conversation is
 * formatted as a labelled text block so the agent has the full context.
 */
export function messagesToAcpPrompt(messages: ChatMessage[]): acp.ContentBlock[] {
  if (messages.length === 0) {
    return [{ type: "text", text: "[empty]" }];
  }

  // Single user message — send directly without wrapping
  if (messages.length === 1 && messages[0].role === "user") {
    return [{ type: "text", text: messages[0].content }];
  }

  // Multiple messages: format as labelled conversation
  const lines: string[] = [];
  for (const msg of messages) {
    const label =
      msg.role === "system" ? "System"
      : msg.role === "user" ? "User"
      : "Assistant";
    lines.push(`[${label}]: ${msg.content}`);
  }
  return [{ type: "text", text: lines.join("\n\n") }];
}

/**
 * Extract the system prompt from a messages array (first system message).
 */
export function extractSystemPrompt(messages: ChatMessage[]): string | null {
  return messages.find((m) => m.role === "system")?.content ?? null;
}
