/**
 * Configuration types and defaults for rest-acp.
 */

export interface RestAcpConfig {
  /** HTTP port to listen on. */
  port: number;
  /** Optional static API key; when set every request must supply it as `Bearer <key>`. */
  apiKey?: string;
  agent: {
    command: string;
    args: string[];
    /** Working directory for the agent process. */
    cwd: string;
    env?: Record<string, string>;
  };
  session: {
    /** How long (ms) a session can be idle before it is killed. */
    idleTimeoutMs: number;
    /** Maximum number of concurrent agent sessions. */
    maxSessions: number;
  };
}

export function defaultConfig(): RestAcpConfig {
  return {
    port: 3000,
    agent: {
      command: "npx",
      args: ["@github/copilot", "--acp", "--yolo"],
      cwd: process.cwd(),
    },
    session: {
      idleTimeoutMs: 30 * 60_000,
      maxSessions: 10,
    },
  };
}
