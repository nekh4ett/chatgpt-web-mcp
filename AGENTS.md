# ChatGPT Web MCP — instructions for agents

When the user asks you to install, set up, check or remove ChatGPT Web MCP, follow the
[skill in this repository](skills/chatgpt-web-mcp/SKILL.md) step by step and report what each check printed.

Rules that always hold:

- The server acts as the user's own ChatGPT account. Send only what the user asked you to send, and only into a new
  chat or a conversation the user named.
- Attach only the files the user asked to share: an attached file is uploaded to their ChatGPT account.
- Never print, log, copy or commit the ChatGPT access token or the contents of `~/.codex/auth.json`.
- Registration goes into the user's own client configuration. Do not add a token to any file of a shared project.
- When changing the code: no dependencies, Node.js 22 built-ins only. Verify with `node src/chatgpt-mcp.cjs --check`
  and one real `chatgpt_send` into a fresh chat (with an attached image when you touched file handling) before you call a
  change done.
