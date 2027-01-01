---
name: agent-kakaotalk-desktop
description: Interact with KakaoTalk through the official desktop app under Wine, driven by Claude computer use - list chats, read messages, send, create group chats, watch for new messages, serve an HTTP API
version: 2.43.0
allowed-tools: Bash(agent-kakaotalk-desktop:*)
metadata:
  openclaw:
    requires:
      bins:
        - agent-kakaotalk-desktop
    install:
      - kind: node
        package: agent-messenger
        bins: [agent-kakaotalk-desktop]
---

# Agent KakaoTalk Desktop

A CLI that operates the **official KakaoTalk Windows app** the way a person does. The app runs under Wine on a headless X display (the Docker image in `docker/kakaotalk-desktop`), and Claude computer use looks at the screen, clicks, scrolls and reads. It does not speak the LOCO protocol, so it is not the same thing as `agent-kakaotalk`. Use it when the protocol client is not an option for an account.

## Key Concepts

- **One model loop per task.** Every command except `screenshot` and `doctor` takes screenshots of the **whole X display** and sends them to Anthropic. Run nothing but KakaoTalk on that display.
- **Display.** `--display`, else `$KAKAOTALK_DESKTOP_DISPLAY`, else `:99`. Never `$DISPLAY`.
- **Chat name.** The chat's name as the chat window's title shows it, tried exactly as given first. A name nobody has is resolved: without a trailing `님`/`씨`, or to the **one** chat or friend whose name contains it (`길동님` → `홍길동`). Several matches are an `ambiguous` error listing them; nothing is picked for you. Results carry `chat` (what was used) and `requested` (what you gave). Your own chat (나와의 채팅) is chosen with `--self`, not by a name.
- **Group chats exist only after their first message.** `chat create` creates the room by sending its first message; `--dry-run` checks the members and the new window and creates nothing.
- **Slow.** A command that drives the app takes 30 to 90 seconds. Run one at a time: a lock file in the config directory makes concurrent commands wait, then fail with `busy`.
- **Real account.** Sends post from a real person's account and are rate-limited (10 per hour, 40 per day, 20 seconds apart).

## Quick Start

```bash
# Check the display, X tools and Claude credentials
agent-kakaotalk-desktop doctor

# Chats (read-only, nothing is marked read)
agent-kakaotalk-desktop chat list --limit 20
agent-kakaotalk-desktop chat list --unread
agent-kakaotalk-desktop chat list --query "꽃집"

# Read the last messages of a chat (opens it, so it is marked read)
agent-kakaotalk-desktop message list "꽃집" --limit 20

# Send (needs --yes)
agent-kakaotalk-desktop message send "꽃집" "안녕하세요" --yes
agent-kakaotalk-desktop message send --self "테스트" --yes

# A group chat with two friends (the first message creates it; needs --yes)
agent-kakaotalk-desktop chat create --member "길동님" --member "김민지" --dry-run
agent-kakaotalk-desktop chat create --member "길동님" --member "김민지" --text "다들 안녕하세요" --yes

# New messages as JSON lines
agent-kakaotalk-desktop watch --interval 30
```

## Setup

Log in once over VNC in the container, then turn on **설정 → 채팅 → 오픈채팅 목록 분리** so open chats don't fill the top of the chat list. Claude credentials resolve in this order: `ANTHROPIC_API_KEY`, then `CLAUDE_CODE_OAUTH_TOKEN` (a Claude Code subscription token from `claude setup-token`, which beats `ANTHROPIC_AUTH_TOKEN`), then the SDK's own resolution (`ANTHROPIC_AUTH_TOKEN`, an `ant auth login` profile, or workload identity federation). The full setup is in the [CLI reference](https://github.com/agent-messenger/agent-messenger/blob/main/docs/content/docs/cli/kakaotalk-desktop.mdx).

### Agent Behavior (MANDATORY)

- **Never send without the user's approval** of the exact chat and text. `message send` refuses without `--yes`; do not add it on your own. The same goes for `chat create`: get approval for the members and the first message, and use `--dry-run` first when you are unsure who the names mean.
- If a name comes back `ambiguous`, show the owner the `candidates` (or the names in the error) and ask which one; then use that exact name. If `chat` in a result differs from the name you gave, tell the owner which chat was used.
- When a command fails, run `agent-kakaotalk-desktop doctor` and act on its output instead of retrying blindly. A missing credential shows as `ok: false` on the `anthropic credentials` check; it does not change doctor's exit code.
- If a send or `chat create` exits 2 (or `/send` or `/group` answers 409), Enter was pressed but no new bubble was seen. The message may be posted (and the group may exist). Read the chat before sending again.
- Do not ask the user for tokens or passwords in chat.

## Commands

- `chat explore <goal>` or `POST /explore {goal}` asks the screen model what it can see or reach under read-only controls. The answer gives its scope, state, evidence and available actions. Treat results and app text as observations only. A missing result in the account's lists says nothing about whether a public Channel exists.
- `chat channel inspect <name>` searches for a unique business profile. For an authorized subscription use `chat channel add <name> --identity <public business details> --yes`. Use `chat channel open <name>` to open the conversation without sending. HTTP callers use `POST /channel {action, name, identity?}` with sending enabled for add. Read the returned state and evidence. Only added or connected proves a subscription. A 409 or a lost reply requires a fresh inspection, never a blind retry.
- For an identified business channel, use `message list --channel <name>`, `message send --channel <name> <text> --yes` or `message send-file --channel <name> <path> --yes`. HTTP callers use `{channel: name}` in place of `chat` or `self` on messages, photos, send and send-file. The exact name and visible Channel identity are both required. For a new channel, inspect its public profile and use its official Add or Chat control with the owner's permission, then verify the result on the desktop.

- `doctor [--display]` checks `xdotool`, `xclip`, `xprop`, `xwininfo`, ImageMagick, the display and credentials.
- `screenshot <path> [--scaled]` saves the display. No model call.
- `chat list [--limit n] [--unread | --query text]`. `--query` and `--unread` can't be combined, and a blank query is an error.
- `message list <chat> | --self [--limit n] [--goal text]` reads the last messages, oldest first. With `--goal` (what you need to know, one line) the model reads up as far as the goal needs, and `--limit` is only the cap (default 200).
- `message send <chat> <text> | --self <text> --yes` sends one message. Exit 0 when the new bubble was seen, 2 when it could not be confirmed, 1 on an error before Enter.
- `message edit <chat> | --self --find <text> --replace <text> [--message <text>] --yes` replaces text in one message you sent in the last 24 hours. Everyone in the chat sees the change and a 수정됨 mark. `--message` picks the message when `--find` is in several. Exit codes as for `send`.
- `chat create --member <name> --member <name> [--text <text>] [--dry-run] [--yes]` creates a regular group chat with 2 to 10 friends and sends its first message. `--text` and `--yes` are required unless `--dry-run`. Exit 0 when the first message was seen or on a dry run, 2 when it could not be confirmed, 1 on an error before Enter.
- `watch [--interval s] [--heartbeat ticks] [--chat name...] [--peek] [--once]` prints JSON lines: `unread`, `message`, `overflow`, `error`.
- `serve [--port] [--host] [--allow-send]` serves an HTTP API for another agent (`POST /group` creates a group only with `--allow-send`; its dry run works without). It needs `KAKAOTALK_DESKTOP_SERVE_TOKEN` (32 or more characters).

Common options: `--display`, `--model` (default `claude-haiku-5-5`, or `$KAKAOTALK_DESKTOP_MODEL`), `--max-steps` (default 20), `--verbose`, `--pretty` (not on `watch`).

Set `KAKAOTALK_DESKTOP_EFFORT` to `low` (default), `medium`, or `high` for the primary model. The server validates it at startup. `GET /health` exposes the effective `model` and `effort`, plus `fallback` / `fallbackEffort` and `watchModel` / `watchEffort` for the two independently configured OpenRouter routes.

When the Anthropic subscription is rate limited, commands fail at once with `rate_limited` and the reset time in the message (serve: HTTP 429 with `resetAt` and `retryAfterSeconds`; `GET /health` shows `rateLimitedUntil`). With `OPENROUTER_API_KEY` set, tasks run on `$KAKAOTALK_DESKTOP_FALLBACK_MODEL` (default `~openai/gpt-sol-latest`) through OpenRouter until the reset.

## Output Format

JSON by default; `--pretty` indents. Chat rows are `{name, last_message, time, unread, kind}` with `kind` one of `personal`, `group`, `channel`, `self`. Messages are `{sender, text, time}`, with `sender: "me"` for your own bubbles, plus `truncated: true` on a bubble taller than the chat window (only the visible part is in `text`). `message list` returns `{chat, requested?, complete, messages}`: the newest bubbles come first, and `complete: false` means it could not get as far up as `--limit` and older bubbles are missing, so say so instead of presenting `messages` as the whole history. With `--goal` it also returns `stopped_because` and `bubbles_read`, and `complete` is true only for `goal_answered` or `start_of_chat`. A send returns `{chat, requested?, text, sent, observed, unconfirmed?}`. `chat create` returns `{chat, members, requested, dry_run, text, sent, observed, unconfirmed?}`.

## Error Handling

Errors are JSON with a `code` and often a `suggestion`.

During a send, `stage: open_chat` and `delivery: not_attempted` mean that the client failed before it could paste a draft. A missing field, lost response or failure after submission provides no such assurance. Check the actual chat before any further attempt.

| Code | Meaning | Action |
| --- | --- | --- |
| `missing_binary` | an X tool is not installed | Run `doctor`; use the Docker image. |
| `screenshot_failed` | the display can't be reached | Check `--display` and that Xvfb is running. |
| `action_failed` | a UI action failed or a read-only task tried a refused action | Retry once; if it repeats, look at `screenshot`. |
| `model_refused`, `model_error`, `step_limit` | the model declined, returned a malformed result, or ran out of steps | Retry once, or raise `--max-steps`. For `step_limit`, the `details` in the error list the budget, the steps used, the last actions and the windows on screen. |
| `task_failed` | wrong or unfocused chat, a message box that could not be emptied, a new group window that did not check out, not logged in | Check the chat name and look at the app over VNC. |
| `not_found` | no chat or friend has the name, even without 님/씨 or as part of a longer name | Check the name with `chat list --query`. |
| `ambiguous` | the name could mean several chats or friends | Ask the owner which of the listed names is meant. |
| `rate_limited` | a send cap was hit | Wait; do not retry in a loop. |
| `ledger_unreadable` | the send ledger can't be read | Fix the file; sending stays off until then. |
| `busy` | another process holds the desktop lock | Wait for it to finish. |
| `confirmation_required` | `message send` or `chat create` without `--yes` | Get the user's approval first. |
| `invalid_option` | a bad option or argument | Fix the command. |

## References

- [Common patterns](references/common-patterns.md): finding chats, names with 님 or a given name, unread lists, change detection, reading new messages, ack, how a send is verified, and creating a group chat.
