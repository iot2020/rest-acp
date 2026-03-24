#!/usr/bin/env node

/**
 * rest-acp CLI entry point.
 *
 * Usage:
 *   rest-acp [options]
 *
 * Options:
 *   --port <number>     HTTP port (default: 3000, env: PORT)
 *   --api-key <key>     API key for Bearer auth (env: API_KEY)
 *   --cwd <dir>         Working directory for the Copilot agent (default: cwd)
 *   --agent <command>   Full agent command string (default: npx @github/copilot --acp --yolo)
 *   --idle-timeout <m>  Session idle timeout in minutes (default: 30)
 *   --max-sessions <n>  Max concurrent sessions (default: 10)
 *   -v, --verbose       Verbose logging
 *   -h, --help          Show this help
 */

import { RestAcpServer } from "../src/server.js";
import { defaultConfig } from "../src/config.js";

function usage(): void {
  console.log(`
rest-acp — OpenAI-compatible REST API server backed by GitHub Copilot (ACP)

Usage:
  rest-acp [options]

Options:
  --port <number>     HTTP port to listen on (default: 3000, env: PORT)
  --api-key <key>     Require this Bearer token on every request (env: API_KEY)
  --cwd <dir>         Working directory for the Copilot agent subprocess
  --agent <command>   Agent command + args as a single string
                      Default: "npx @github/copilot --acp --yolo"
  --idle-timeout <m>  Minutes before an idle session is cleaned up (default: 30)
  --max-sessions <n>  Max concurrent user sessions (default: 10)
  -v, --verbose       Enable verbose logging
  -h, --help          Show this help

Examples:
  rest-acp
  rest-acp --port 8080 --api-key mysecret
  rest-acp --cwd /path/to/project --agent "npx @github/copilot --acp --yolo"
  API_KEY=mysecret PORT=8080 rest-acp
`);
}

interface ParsedArgs {
  port?: number;
  apiKey?: string;
  cwd?: string;
  agent?: string;
  idleTimeout?: number;
  maxSessions?: number;
  verbose: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): ParsedArgs {
  const result: ParsedArgs = { verbose: false, help: false };
  const args = argv.slice(2);
  let i = 0;

  while (i < args.length) {
    const arg = args[i];
    switch (arg) {
      case "--port": {
        const n = parseInt(args[++i] ?? "", 10);
        if (!isNaN(n)) result.port = n;
        break;
      }
      case "--api-key":
        result.apiKey = args[++i];
        break;
      case "--cwd":
        result.cwd = args[++i];
        break;
      case "--agent":
        result.agent = args[++i];
        break;
      case "--idle-timeout": {
        const n = parseInt(args[++i] ?? "", 10);
        if (!isNaN(n)) result.idleTimeout = n;
        break;
      }
      case "--max-sessions": {
        const n = parseInt(args[++i] ?? "", 10);
        if (!isNaN(n)) result.maxSessions = n;
        break;
      }
      case "-v":
      case "--verbose":
        result.verbose = true;
        break;
      case "-h":
      case "--help":
        result.help = true;
        break;
    }
    i++;
  }

  return result;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv);

  if (args.help) {
    usage();
    process.exit(0);
  }

  const config = defaultConfig();

  // Port: CLI > env > default
  if (args.port !== undefined) {
    config.port = args.port;
  } else if (process.env["PORT"]) {
    const n = parseInt(process.env["PORT"], 10);
    if (!isNaN(n)) config.port = n;
  }

  // API key: CLI > env
  config.apiKey = args.apiKey ?? process.env["API_KEY"];

  // Agent CWD
  if (args.cwd) config.agent.cwd = args.cwd;

  // Agent command (split on spaces, first token is the executable)
  if (args.agent) {
    const parts = args.agent.trim().split(/\s+/);
    config.agent.command = parts[0] ?? "npx";
    config.agent.args = parts.slice(1);
  }

  if (args.idleTimeout !== undefined) {
    config.session.idleTimeoutMs = args.idleTimeout * 60_000;
  }
  if (args.maxSessions !== undefined) {
    config.session.maxSessions = args.maxSessions;
  }

  const log = args.verbose
    ? (msg: string) => console.log(`[rest-acp] ${msg}`)
    : (msg: string) => {
        // Keep startup + error messages even in quiet mode; suppress per-session noise
        if (!msg.startsWith("[")) console.log(`[rest-acp] ${msg}`);
      };

  const server = new RestAcpServer(config, log);

  const shutdown = async (signal: string) => {
    console.log(`\n[rest-acp] Received ${signal}, shutting down...`);
    await server.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await server.start();
}

main().catch((err) => {
  console.error("[rest-acp] Fatal error:", err);
  process.exit(1);
});
