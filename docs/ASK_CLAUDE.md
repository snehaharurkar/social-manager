# Ask Claude chat panel

The **Ask Claude** button in the top bar opens a chat with Claude that can use the app's own data.

## What Claude can do

| Tool | What it does | Needs your approval? |
|---|---|---|
| get_channel_status | Channels, token expiry, pending/failed posts, recent failures | No (read only) |
| search_comments / get_comment | Find and open YouTube / Instagram / Facebook comments | No (read only) |
| search_knowledge | Knowledge base, course catalog and saved links | No (read only) |
| get_daily_jobs_status | Daily Jobs schedule, last runs, one run in detail | No (read only) |
| list_missions / get_mission | Mission Control missions and their tasks | No (read only) |
| list_scheduled_posts | Publishing queue | No (read only) |
| save_post_draft | Saves a post as a draft (nothing is published) | No |
| reply_to_comment | Posts a public reply | **Yes** |
| run_daily_jobs_now | Starts a Daily Jobs run, which posts to all configured channels | **Yes** |
| start_mission | Starts a Mission Control mission (default: asks before each action) | **Yes** |

For the last three, Claude shows an Approve / Decline card in the chat. Nothing happens until the
workspace owner/admin presses Approve. Sending a new message instead counts as Decline.

## Setup

- Uses the Anthropic API key from **Settings > AI** (`ANTHROPIC_API_KEY`).
- Default model `claude-sonnet-5-5`, effort `medium`. Change both from the gear icon in the panel
  (stored as `ASSISTANT_MODEL` / `ASSISTANT_EFFORT` settings).
- Answers stream as they are written. Press the square button to stop.
- Each user has their own chat history (clock icon). Every tool Claude used is kept in
  `assistant_actions` as an audit trail; token usage is logged to `ai_usage_logs` as `assistant_chat`.

## Database (migration 024, additive only)

`assistant_conversations`, `assistant_messages`, `assistant_actions`. No existing table is changed.

## Tests

- Mocked (real Postgres, fake Claude, no posting): `npx vitest run tests/assistant/assistant.mocked.test.js`
- Live (real Claude API, read-only, under $0.01): `set ASSISTANT_LIVE=1 && npx vitest run tests/assistant/assistant.live.test.js`
