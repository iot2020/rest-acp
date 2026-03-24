/**
 * Spawn and manage ACP agent subprocesses.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { Writable, Readable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import packageJson from "../../package.json" with { type: "json" };
import type { RestAcpClient } from "./client.js";

export interface AgentProcessInfo {
  process: ChildProcess;
  connection: acp.ClientSideConnection;
  sessionId: string;
}

export async function spawnAgent(params: {
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  client: RestAcpClient;
  log: (msg: string) => void;
}): Promise<AgentProcessInfo> {
  const { command, args, cwd, env, client, log } = params;

  // On Windows, shell mode avoids EINVAL/ENOENT for command shims like npx.
  const useShell = process.platform === "win32";

  log(`Spawning agent: ${command} ${args.join(" ")} (cwd: ${cwd}, shell=${useShell})`);

  // On Windows, add UTF-8 hints so the agent subprocess decodes stdin/stdout
  // as UTF-8 instead of the system ANSI code page (e.g. GBK on Chinese Windows).
  const utf8Env: Record<string, string> =
    process.platform === "win32"
      ? { PYTHONUTF8: "1", LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" }
      : {};

  const proc = spawn(command, args, {
    stdio: ["pipe", "pipe", "inherit"],
    cwd,
    env: { ...process.env, ...utf8Env, ...env },
    shell: useShell,
  });

  proc.on("error", (err) => log(`Agent process error: ${String(err)}`));
  proc.on("exit", (code, signal) => log(`Agent process exited: code=${code} signal=${signal}`));

  if (!proc.stdin || !proc.stdout) {
    proc.kill();
    throw new Error("Failed to get agent process stdio");
  }

  const input = Writable.toWeb(proc.stdin);
  const output = Readable.toWeb(proc.stdout) as ReadableStream<Uint8Array>;
  const stream = acp.ndJsonStream(input, output);

  const connection = new acp.ClientSideConnection(() => client, stream);

  log("Initializing ACP connection...");
  const initResult = await connection.initialize({
    protocolVersion: acp.PROTOCOL_VERSION,
    clientInfo: {
      name: packageJson.name,
      title: packageJson.name,
      version: packageJson.version,
    },
    clientCapabilities: {
      fs: {
        readTextFile: true,
        writeTextFile: true,
      },
    },
  });
  log(`ACP initialized (protocol v${initResult.protocolVersion})`);

  log("Creating ACP session...");
  const sessionResult = await connection.newSession({
    cwd,
    mcpServers: [],
  });
  log(`ACP session created: ${sessionResult.sessionId}`);

  return {
    process: proc,
    connection,
    sessionId: sessionResult.sessionId,
  };
}

/**
 * Create a fresh ACP session on an existing connection without respawning the
 * agent process. Use this when the conversation context should be reset but the
 * process is still healthy.
 */
export async function resetAgentSession(
  agentInfo: AgentProcessInfo,
  cwd: string,
  log: (msg: string) => void,
): Promise<AgentProcessInfo> {
  log("Resetting ACP session (reusing process)...");
  const sessionResult = await agentInfo.connection.newSession({
    cwd,
    mcpServers: [],
  });
  log(`New ACP session: ${sessionResult.sessionId}`);
  return { ...agentInfo, sessionId: sessionResult.sessionId };
}

export function killAgent(proc: ChildProcess): void {
  if (!proc.killed) {
    proc.kill("SIGTERM");
    setTimeout(() => {
      if (!proc.killed) proc.kill("SIGKILL");
    }, 5_000).unref();
  }
}
