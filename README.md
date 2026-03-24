# rest-acp

OpenAI-compatible REST API server backed by **GitHub Copilot** via the [Agent Client Protocol (ACP)](https://agentclientprotocol.org/).

Exposes a drop-in `/v1/chat/completions` endpoint so any OpenAI-compatible client (LangChain, Open WebUI, curl, etc.) can talk to Copilot without modification.

---

## Features

- `GET  /v1/models` — list available models
- `POST /v1/chat/completions` — non-streaming and streaming (SSE) responses
- Persistent per-user Copilot subprocess — multi-turn context is preserved between requests
- Optional Bearer token authentication
- CORS enabled for browser clients
- Session cleanup for idle users

---

## Requirements

- Node.js ≥ 20
- GitHub Copilot access (the agent is launched via `npx @github/copilot --acp --yolo`)

---

## Installation

```bash
cd rest-acp
npm install
npm run build
```

---

## Usage

### Start the server

```bash
node dist/bin/rest-acp.js
```

Defaults: port `3000`, agent cwd = current directory, no authentication.

### CLI options

```
Options:
  --port <number>     HTTP port to listen on       (default: 3000, env: PORT)
  --api-key <key>     Require this Bearer token     (env: API_KEY)
  --cwd <dir>         Working directory for the Copilot agent subprocess
  --agent <command>   Agent command + args as a single string
                      Default: "npx @github/copilot --acp --yolo"
  --idle-timeout <m>  Minutes before idle sessions are cleaned up (default: 30)
  --max-sessions <n>  Max concurrent user sessions  (default: 10)
  -v, --verbose       Enable verbose logging
  -h, --help          Show help
```

### Examples

```bash
# Basic start
node dist/bin/rest-acp.js

# Custom port and API key
node dist/bin/rest-acp.js --port 8080 --api-key mysecret

# Point the agent at a specific project directory
node dist/bin/rest-acp.js --cwd /path/to/project

# Use environment variables
PORT=8080 API_KEY=mysecret node dist/bin/rest-acp.js

# Verbose logging
node dist/bin/rest-acp.js --verbose
```

---

## API

### GET /v1/models

Returns the list of available models.

```bash
curl http://localhost:3000/v1/models
```

```json
{
  "object": "list",
  "data": [
    {
      "id": "copilot",
      "object": "model",
      "created": 1711234567,
      "owned_by": "github"
    }
  ]
}
```

---

### POST /v1/chat/completions

Accepts the standard OpenAI chat completions request body.

#### Non-streaming

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "copilot",
    "messages": [
      {"role": "user", "content": "Explain what ACP is in one sentence."}
    ]
  }'
```

#### Streaming (SSE)

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "copilot",
    "stream": true,
    "messages": [
      {"role": "user", "content": "Write a hello world in Python."}
    ]
  }'
```

#### Multi-turn conversation

Pass the full conversation history in `messages` on each request, exactly as you would with the OpenAI API. The server tracks how many messages it has already forwarded to the agent and only sends new ones, so context accumulates correctly.

```bash
# Turn 1
curl http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"copilot","user":"alice","messages":[{"role":"user","content":"My name is Alice."}]}'

# Turn 2 — agent remembers the name
curl http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"copilot","user":"alice","messages":[{"role":"user","content":"My name is Alice."},{"role":"assistant","content":"Nice to meet you, Alice!"},{"role":"user","content":"What is my name?"}]}'
```

#### With authentication

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer mysecret" \
  -H "Content-Type: application/json" \
  -d '{"model":"copilot","messages":[{"role":"user","content":"Hello!"}]}'
```

---

## Session management

Each unique value of the `user` field in the request body maps to an independent Copilot agent subprocess. Sessions are:

- **Reused** across requests with the same `user` key — conversation context is preserved.
- **Reset automatically** when:
  - The Copilot agent process exits.
  - The `messages` array shrinks (client started a new conversation).
  - The system prompt changes.
- **Cleaned up** after the configured idle timeout (default 30 minutes).

---

## Architecture

```
HTTP client
    │  POST /v1/chat/completions
    ▼
RestAcpServer  (src/server.ts)
    │  parse request, route sessions
    ▼
SessionManager  (src/acp/session.ts)
    │  per-user persistent session
    ▼
RestAcpClient + AgentManager  (src/acp/client.ts, agent-manager.ts)
    │  ACP protocol over stdio
    ▼
Copilot agent subprocess  (npx @github/copilot --acp --yolo)
```

---

## License

MIT
