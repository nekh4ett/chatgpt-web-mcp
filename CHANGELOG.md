# Changelog

## 1.2.1

- Added conversation listing, MCP task support, skill discovery and request budgets. A hold or service refusal pauses requests.
- Added instructions for clients managed by an MCP gateway.

## 1.1.0 — 2026-11-27

- `chatgpt_send` attaches local images and documents (`files`) and can save what ChatGPT produced (`download_dir`).
- New tool `chatgpt_download`: images and files of a conversation to local disk.
- `chatgpt_read` lists the images and files of each message and no longer shows hidden and internal tool messages.
- A send now waits for an answer that finishes in the background (a slow image) before it returns.

## 1.0.0 — 2026-11-27

- First public release: a stdio MCP server with `chatgpt_send`, `chatgpt_read`, `chatgpt_models` and `chatgpt_check`.
- `--check` prints whether your ChatGPT sign-in works, without an MCP client.
- Setup instructions for agents in `AGENTS.md` and an Agent Skill in `skills/chatgpt-web-mcp`.
