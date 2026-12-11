---
name: chatgpt-web-mcp
description: Install, check and use ChatGPT Web MCP — a server that sends a prompt into the user's own chatgpt.com conversation and reads the answer back. Use when the user asks to set up ChatGPT Web MCP, to ask ChatGPT something from this agent, to continue a chatgpt.com conversation, or when the chatgpt_* tools are missing or fail.
---

# ChatGPT Web MCP

## Managed MCP clients

When the client already has a hub gateway, register the server once in its private upstream policy. Keep only the hub entry in the client. Skip the direct registration steps below. Use FindMcp with query `chatgpt`, DescribeTools for the matching tool names, then CallTool. On a shared instance restrict the entry to the account owner. Keep server-side paths unavailable to other users.

The server checks `hold` in its state directory (`CHATGPT_MCP_STATE_DIR`, by default `~/.local/state/chatgpt-web-mcp`). A 403 or 429 pauses requests. Respect the pause. Use `chatgpt_list` to locate a requested conversation. Do not retry a write without checking its outcome.

## Install

1. Check Node.js: `node --version` must print 22 or newer. If it is older or missing, tell the user and stop.
2. Check the sign-in: `npx -y github:nekh4ett/chatgpt-web-mcp --check`.
   - `Ready · N models …` — continue.
   - `Not ready · No ChatGPT sign-in found …` — the user has to sign in once. Ask them to run `codex login` and choose
     **Sign in with ChatGPT** (Codex CLI: `npm install -g @openai/codex`), then run the check again. Never ask the
     user to paste a token into the chat.
   - `Not ready · … 401 …` — the sign-in expired: `codex login` again.
3. Register the server in the user's client, user scope:
   - Claude Code: `claude mcp add --scope user chatgpt-web -- npx -y github:nekh4ett/chatgpt-web-mcp`
   - Codex: `codex mcp add chatgpt-web -- npx -y github:nekh4ett/chatgpt-web-mcp`, then add
     `tool_timeout_sec = 1800` under `[mcp_servers.chatgpt-web]` in `~/.codex/config.toml` (Codex stops a tool call
     after 60 s by default).
   - Another client: a stdio server, command `npx`, arguments `-y`, `github:nekh4ett/chatgpt-web-mcp`.
   - From a clone instead of npx: command `node`, argument the absolute path of `src/chatgpt-mcp.cjs`.
4. Confirm the entry: `claude mcp get chatgpt-web` or `codex mcp get chatgpt-web`.
5. Tell the user to start a new session: MCP servers load when a session starts. In the new session `chatgpt_models`
   should list their models.

## Use

- `chatgpt_models` — the model slugs of this account. Pass one as `model`, or leave `auto`.
- `chatgpt_send` with `text` starts a new chat and returns the answer, the chat's URL and its `conversation_id`.
  Keep the id for follow-ups and pass it as `conversation` to continue the same chat.
- Show ChatGPT something: pass absolute paths in `files`. Images (png, jpg, gif, webp) are seen by the model;
  other files (pdf, md, txt, csv, docx, …) go as documents.
- Get images back: pass `download_dir` (an absolute directory) to `chatgpt_send`, or call `chatgpt_download` with
  the `conversation` afterwards. Both return the saved paths; open a path to look at the image. `chatgpt_download`
  with a `file_id` from `chatgpt_read` fetches one file from an older message.
- `chatgpt_check` with `conversation` confirms the chat is reachable and shows its last message. It sends nothing.
- `chatgpt_read` with `conversation` returns the last messages of a chat (`limit`, default 6), also for chats the
  user started in the browser.
- Long answers: raise `timeout_seconds` (default 300, at most 1800). If a send times out, call `chatgpt_read` before
  sending again: the message may have landed.
- Use chatgpt_download for a file linked by the assistant. Respect CHATGPT_MCP_NO_SERVER_PATHS.

## Limits to tell the user about

- Messages count against the plan. Use temporary only for a new text-only chat when requested.
- Attached files and generated images stay in their ChatGPT account like anything uploaded in the browser.
- The server follows ChatGPT Web's own handshake. If ChatGPT changes it, sends fail with 403 until the server is
  updated; `chatgpt_read` usually keeps working.

## Remove

`claude mcp remove --scope user chatgpt-web` or `codex mcp remove chatgpt-web`.
