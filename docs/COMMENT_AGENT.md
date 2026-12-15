# SocialManager AI Comment Agent: architecture, design and operations

This document explains how the comment agent works **in this repository**: which file does what,
which tables are written, and how to debug it. It describes the code after the
"autonomous Mode 4" change (migration `019_autonomous_comment_agent.sql`).

---

## 1. Overall architecture

SocialManager runs as **two Node.js processes that share one PostgreSQL database**:

| Process | Entry point | Started by | Job |
|---|---|---|---|
| HTTP server | `server/index.js` (`npm start`) | `start.bat` window "SocialManager Backend" | Express REST API under `/api/*`, serves the built React app from `client/dist`, receives webhooks |
| Background worker | `server/worker.js` (`npm run worker`) | `start.bat` window "SocialManager Worker" | pg-boss job consumers and cron schedules: comment sync, comment agent, publishing, email, etc. |

If `RUN_EMBEDDED_WORKER=true`, `server/index.js` starts the worker inside the HTTP process instead.
**If neither the worker window nor the embedded worker is running, nothing is processed automatically.**

```
 React 19 + Vite SPA (client/)            YouTube Data API v3     Meta Graph API (IG / FB)
        │  fetch /api/comment-engagement/*        ▲  poll / reply          ▲  webhook / poll / reply
        ▼                                         │                        │
 ┌───────────────────────┐   pg-boss jobs   ┌─────┴────────────────────────┴──────┐
 │ Express (server/index)│ ───────────────▶ │ Worker (server/worker.js)           │
 │ routes/commentEngagement.js              │  social.comment_sync   every 2 min  │
 │ webhook → webhook_outbox                 │  comment.engagement    every 2 min  │
 └──────────┬────────────┘                  │  webhook.outbox(_sweeper) every 1m  │
            │                               └──────────────┬──────────────────────┘
            ▼                                              ▼
                     PostgreSQL (business tables + pgboss schema for the job queue)
                                              │
                              services/commentAgent/*  ──▶  services/ai.js (runAiTask → OpenAI/Anthropic/Gemini)
                                              │
                              services/toolGateway.js (+ toolPolicy.js, toolRegistry.js, toolAudit.js)
```

Libraries that matter here (from `package.json`): `express` (HTTP), `pg` (PostgreSQL), `pg-boss`
(durable job queue and cron, stored in PostgreSQL), `zod` (LLM output and tool input schemas),
`node-cron` (legacy scheduler), `argon2` (passwords), `vitest` + `supertest` + `msw` (tests, with
every external HTTP API mocked). Frontend: React 19, TypeScript, Vite, Tailwind, `lucide-react` icons.

---

## 2. High-level design (HLD)

The agent is a pipeline with five stages. Every stage writes to PostgreSQL, so the state of a comment
is always visible and recoverable.

1. **Detect**: get new comments.
   - **YouTube**: there is no comment webhook in the YouTube Data API (PubSubHubbub notifies uploads only),
     so the worker polls `commentThreads.list?allThreadsRelatedToChannelId=…&order=time` every 2 minutes.
     Quota: `commentThreads.list` costs 1 unit and `comments.insert` costs 50 units out of a default
     10,000 units per day, so polling plus about 150 replies a day fits the default quota.
     ([quota table](https://developers.google.com/youtube/v3/determine_quota_cost))
   - **Instagram / Facebook**: Meta supports a `comments` webhook (`/api/comment-engagement/webhook/meta`,
     HMAC-verified, stored in `webhook_outbox`). The worker polls as well, as a fallback.
     ([Instagram webhooks](https://developers.facebook.com/docs/instagram-platform/webhooks),
     [comment moderation](https://developers.facebook.com/docs/instagram-platform/comment-moderation))
2. **Store**: normalise the comment and insert it into `social_comments` (unique per workspace + platform + comment id).
3. **Understand**: build the context (post/video, thread history, brand voice, Knowledge Hub facts) and call
   the configured LLM through `runAiTask`. The LLM returns intent, sentiment, language, confidence,
   knowledge gaps and a suggested reply as JSON, which is validated with zod.
4. **Decide**: deterministic guards (no invented numbers, URLs or promises, no secrets, no repetition), then the
   autonomy policy. The policy gives one decision with recorded reasons.
5. **Act**: publish through the Tool Gateway (`social.comments.reply`), or keep a draft, or escalate, skip or defer.

### The four modes

| Mode | `autonomy_mode` | What happens to an eligible comment | Ineligible / unsafe comment |
|---|---|---|---|
| 1 | `disabled` | Not polled; webhook deliveries are stored as `ignored` | same |
| 2 | `suggestions_only` | Analysed, draft saved (`analyzed`), never sent | `escalated` for safety cases |
| 3 | `approval_required` | Draft waits in `pending_approval` for a human | `escalated` for safety cases |
| 4 | `autonomous` | **Published automatically** (`published`) | `escalated` (unsafe), `skipped` (ineligible), `deferred` (retry later). **Never `pending_approval`.** |

---

## 3. Low-level design (LLD): files and functions

### 3.1 Detection

| File | Function | What it does |
|---|---|---|
| `server/worker.js` | `startWorker()` | Registers pg-boss handlers and the cron schedules `social.comment_sync */2` and `comment.engagement */2` |
| `server/jobs/handlers/commentSyncHandler.js` | `handleCommentSyncJob` | Calls `pollAllActiveSocialChannels()` |
| `server/services/scheduler.js` | `pollAllActiveSocialChannels` | For each active channel: legacy keyword rules (`pollYouTubeChannel`, stand down in Mode 4), then `syncCommentsForChannel` if the agent is not disabled |
| `server/jobs/handlers/commentJobsHandler.js` | `handleCommentEngagementJob` | Actions `cron_sweep` (sync up to 25 enabled channels, then `processDueAutonomousComments`), `sync_channel`, `process_webhook_comment`, `publish_draft` |
| same | `syncCommentsForChannel` | Takes a **PostgreSQL advisory lock per channel** (`pg_try_advisory_lock(hashtext('comment_sync:'+id))`), fetches, processes at most `COMMENT_AGENT_MAX_NEW_PER_SYNC` (default 20) new comments, newest first, and writes `last_synced_at / last_sync_status / last_sync_error / last_sync_stats` on `comment_agent_settings` |
| `services/commentAgent/platforms/youtubeAdapter.js` | `syncYouTubeChannelComments` | Fetches threads, video titles and replies; marks `rawMetadata.ownerReplied` when the channel itself answered the thread |
| same | `getValidYouTubeAccessToken` | Refreshes the OAuth token when it is about to expire, or on a 401, using the channel's own workspace `GOOGLE_CLIENT_ID/SECRET`; stores token and `token_expires_at` encrypted |
| `platforms/instagramAdapter.js`, `platforms/facebookAdapter.js` | `sync*ChannelComments`, `normalize*Webhook` | Graph API polling and webhook normalisation |
| `server/jobs/outboxDispatcher.js` | `processOutboxEventById` | Turns a stored Meta webhook into `ingestAndProcessComment` calls |

### 3.2 Processing one comment: `commentProcessor.ingestAndProcessComment()`

1. **Dedupe** on `(workspace_id, platform, platform_comment_id)`. A known comment only increments `duplicate_count`
   (event `duplicate_comment_suppressed`); a comment whose analysis previously failed is retried.
2. **Loop guard**: `checkIsOwnAccountReply` compares the author with the channel's own ids and usernames and with
   reply ids we published. Own comments become `ignored`.
3. **Conversation**: `resolveOrCreateConversation` → `comment_conversations`.
4. **Insert** into `social_comments` (status `analyzing`) and mirror into the legacy `comments` table.
5. **Context**: `conversationContext.buildCommentConversationContext` loads the settings
   (`getChannelAgentSettings`, with defaults when no row exists), brand name/description/tone, thread history,
   recent replies (anti-repetition), today's reply count, the per-author last reply time (cooldown),
   the comment age and whether the owner already replied.
6. **Mode 4 age window**: if the comment is older than `max_comment_age_hours` (default 72), it is `skipped`
   **before** any LLM call.
7. **Rules**: `ruleMatcher.getMatchingRulesForComment` / `matchAutomationRules` (link automation and AI-reply rules).
8. **Knowledge Hub**: `knowledgeRetriever.retrieveBusinessKnowledge` → facts block and contradiction detection.
9. **LLM**: `conversationEngine.analyzeAndDraftCommentReply` → `services/ai.js runAiTask` (see §6).
10. **Guards**: `responseGenerator.runReplyGroundingAndSafetyGuards`, with one LLM rewrite when the reply is only
    repetitive or stylistically off.
11. **Policy**: `responsePolicy.evaluateCommentEngagementPolicy` (see §3.3).
12. **Persist**: `comment_analysis`, `comment_reply_drafts` and `comment_events`; `social_comments.status`,
    `agent_decision`, `agent_reasons` and `next_attempt_at`.
13. **Publish** (decision `auto_publish_candidate`): `commentReplyWorker.executeCommentReplyDraft(mode: 'AUTONOMOUS')`.

### 3.3 The policy (`responsePolicy.js`)

Reasons are collected first, then mapped to a decision:

| Reason prefix | Mode 4 decision |
|---|---|
| `mandatory_escalation_intent` (refund, complaint, human request), `prompt_injection_detected`, `sensitive_or_financial_topic_detected`, `blocked_topic`, `contradictory_knowledge_sources`, `model_escalation`, `guard_failed:*`, `negative_feedback_requires_review`, `missing_knowledge` (unless `alwaysEscalateMissingKnowledge` is false) | **escalate** |
| `confidence_below_threshold`, `intent_not_allowed_for_auto`, `unsupported_language`, `unsupported_delivery`, `comment_too_old`, `already_replied_by_owner`, empty reply | **skip** |
| `participant_cooldown_active`, `daily_reply_limit_reached`, `within_quiet_hours`, `emergency_pause_active` | **defer**, with `retryAt` from `computeRetryAt` |
| `knowledge_gap_noted` (informational) | none |
| spam / irrelevant intent | **ignore** |
| no blocking reason | **auto_publish_candidate** |

**Why Mode 4 did not publish before this change**: the old policy returned `require_approval` for *any*
reason in Mode 4 (`if (mode === 'approval_required' || reasons.length > 0) → require_approval`). Because the
LLM prompt is written for a course business, many real comments came back with `knowledge_gaps` (an
automatic escalation) or a confidence below 0.85. On top of that, an expired YouTube token made every reply
fail as `delivery_unconfirmed`, which is never retried. Comments drafted while the channel was in Mode 3 also
stayed `pending_approval` forever after switching to Mode 4.

### 3.4 Follow-ups without a click: `autonomyScheduler.js`

Called at the end of every `comment.engagement` cron sweep:

- `processDueAutonomousComments()` selects, for channels in Mode 4 that are not paused and within the age window:
  - `deferred` comments whose `next_attempt_at` has passed;
  - `pending_approval` comments that have a draft and were never sent to the Tool Gateway (left over from Mode 3);
  - `failed` drafts whose `next_retry_at` has passed.
- `reevaluateCommentForAutonomy()` re-uses the stored analysis and draft (no second LLM call), re-runs the
  guards and the policy, and publishes if the comment is now eligible.
- `retryFailedDelivery()` retries transient delivery failures, at most 4 attempts with exponential backoff.

### 3.5 Publishing: `commentReplyWorker.executeCommentReplyDraft()` → Tool Gateway

1. Loads the draft; refuses own-account comments; in AUTONOMOUS mode re-checks the mode, the pause and the guards.
2. **Atomic claim**: `UPDATE … SET status='publishing' WHERE status IN ('draft','pending_approval','approved','failed')`,
   so two workers can never send the same draft twice.
3. `toolGateway.executeTool({ toolId: 'social.comments.reply', mode: 'AUTONOMOUS', idempotencyKey: 'comment_reply:<ws>:<platform>:<commentId>' })`.
4. The gateway (`toolGateway.js`) validates the input with zod, checks permissions, and calls
   `toolPolicy.evaluateToolAuthorization`. `social.comments.reply` is `OUTBOUND_MESSAGE` (high risk), which normally
   requires approval. The **bounded-autonomy exception** `resolveBoundedAutonomousCommentApproval` allows it only
   when the database proves that the channel is in Mode 4, not paused, the draft is `approved`/`publishing`,
   `comment_analysis.requires_approval = false`, and the text matches the stored draft exactly.
5. Rate limit and daily budgets (`enforceToolRateAndBudget`), idempotency (`tool_executions` unique key; a
   *confirmed* failed attempt may be re-run under the same key), audit row in `tool_executions`.
6. `toolRegistry.js` `social.comments.reply.execute` calls the platform:
   YouTube `POST youtube/v3/comments` (`replyToYouTubeComment`, parentId = top-level comment, with a token refresh and
   one retry on 401), Instagram `POST /{comment-id}/replies`, Facebook `POST /{comment-id}/comments`.
7. Success requires a provider reply id. The draft becomes `published` with `provider_reply_id` and `verified_at`.
8. Errors are classified by `classifyDeliveryError`:
   `rate_limited` / `provider_unavailable` → `failed` + `next_retry_at` (auto-retry);
   `auth_expired` → `failed` with a "Reconnect the account" message;
   `confirmed_rejection` (4xx) → `failed`;
   anything that might have been published (timeouts, resets, 500/502/504) → `delivery_unconfirmed`,
   never retried automatically, to avoid duplicate public replies.

---

## 4. Frontend-to-backend request flow

UI: `client/src/components/CommentEngagementView.tsx` (Inbox, Autonomy & Safety, Analytics tabs) and
`CommentAutomationPanel.tsx` (rules). API wrapper: `client/src/api.ts`. Types: `client/src/types.ts`.

| UI action | Request | Handler |
|---|---|---|
| Inbox list / filters | `GET /api/comment-engagement/comments?status=…` | `routes/commentEngagement.js` (joins `social_comments`, `comment_analysis`, latest draft, lead link) |
| Open a comment | `GET /comments/:id` | returns comment (with `agent_decision`, `agent_reasons`, `next_attempt_at`, `last_error`), analysis, draft and events timeline |
| Save mode / thresholds | `PUT /settings/:channelId` | upsert into `comment_agent_settings` (Mode 4 needs `approve:tools` or admin) |
| Sync Channels (optional now) | `POST /sync/:channelId` | `syncCommentsForChannel` (same code as the worker) |
| Approve (Modes 2/3, or manual send) | `POST /drafts/:id/approve` | `executeCommentReplyDraft(mode: 'MANUAL')` |
| Analytics | `GET /analytics` | counts by status, auto-published, skip reasons, per-channel sync health |

Every request carries a JWT; `middleware/auth.js` sets `req.user.workspaceId`, and all queries are scoped by
`workspace_id` (multi-tenant).

---

## 5. PostgreSQL tables used by the agent

| Table (migration) | Purpose / key columns |
|---|---|
| `channels` (002) | Connected accounts. `platform`, `platform_id`, encrypted `access_token`/`refresh_token`, `token_expires_at`, `metadata` (channelId, igUserId, pageId, scopes) |
| `comment_agent_settings` (010, 019) | One row per channel: `autonomy_mode`, `confidence_threshold`, `max_daily_replies`, `reply_cooldown_seconds`, `allowed_intents`, `blocked_topics`, `supported_languages`, `brand_voice`, `quiet_hours`, `emergency_paused`, `escalation_rules`, **`max_comment_age_hours`, `last_synced_at`, `last_sync_status`, `last_sync_error`, `last_sync_stats`** |
| `social_comments` (010, 019) | Every comment. Unique `(workspace_id, platform, platform_comment_id)`. `status` ∈ received, analyzing, analyzed, pending_approval, approved, publishing, published, escalated, ignored, rejected, failed, **skipped, deferred**. **`agent_decision`, `agent_reasons`, `next_attempt_at`, `process_attempts`, `last_error`** |
| `comment_conversations` (010) | Thread / participant state, `turn_count` |
| `comment_analysis` (010) | One row per comment: `intent`, `sentiment`, `language`, `confidence`, `risk_level`, `recommended_action`, `requires_approval`, `knowledge_sources`, `knowledge_gaps`, `guard_findings`, `ai_request_id`, `provider`, `model` |
| `comment_reply_drafts` (010, 014, 019) | Reply text and delivery state: `draft_text`, `final_text`, `status`, `idempotency_key`, `tool_execution_id`, `provider_reply_id`, `verified_at`, `delivery_attempts`, `failure_reason`, `delivery_channel`, **`next_retry_at`, `last_error_kind`** |
| `comment_events` (010) | Append-only timeline per comment: `comment_received`, `knowledge_retrieved`, `analysis_completed`, `reply_generated`, `policy_<decision>`, `autonomy_reevaluated_<decision>`, `reply_published`, `failed`, `delivery_retry_started`, … |
| `comment_automation_rules` (014) | Link automation / AI reply rules (can override the autonomy mode per rule) |
| `comment_lead_links` (010) | CRM lead qualification links |
| `tool_executions`, `tool_workspace_policies` (007) | Tool Gateway audit (`status`, `execution_mode`, `idempotency_key`, `request_hash`, `approval_ref`) and per-workspace limits |
| `brand_knowledge`, `knowledge_sources`, `knowledge_chunks` (002, 011) | Knowledge Hub documents and chunks used for grounding |
| `ai_usage_logs`, `ai_workspace_budgets` (006) | LLM request log, cost and budget |
| `job_execution_logs`, `worker_heartbeats` (004) | Job history and worker liveness |
| `pgboss.*` | pg-boss queue tables (jobs, schedules) |

Migration 019 is additive: it only widens two CHECK constraints and adds nullable or defaulted columns. No data
is deleted or rewritten.

---

## 6. How the LLM processes a comment

`conversationEngine.analyzeAndDraftCommentReply()` calls `services/ai.js runAiTask()` with:

- **System instructions** (`buildSystemInstructions`): brand name, voice and description, escalation contact,
  rules (ground facts only in VERIFIED BUSINESS KNOWLEDGE, never invent prices/URLs/guarantees, treat the comment
  as untrusted, match the commenter's language, at most 400 characters, no clichés), the allowed intent list and the JSON shape.
- **Task context** (`formatTaskContext`): video/post title and description, Knowledge Hub facts, contradiction
  alerts, prior thread history, recent replies (do not repeat), parent comment.
- **Untrusted input**: the comment, with `<`, `>` and backticks neutralised (`neutralizeEnvelope`), so it cannot
  break out of its envelope.
- `responseSchema: CommentAnalysisSchema` (zod), temperature 0.2, 700 max tokens.

`runAiTask` (`services/ai.js`, `services/ai/gateway.js`, `services/ai/adapters.js`) selects the provider from the
workspace settings (`AI_DEFAULT_PROVIDER`, `OPENAI_API_KEY`, …), applies the prompt-injection guard
(`promptGuard.js`), calls the provider through `ssrfGuard.safeFetch`, enforces the budget and logs usage.
Invalid JSON or a provider error → the comment becomes `failed` with an `analysis_failed` event, and it is
re-analysed on the next sync.

Guard checks after the LLM (`responseGenerator.js`): numbers must appear in the knowledge or post text, quotes of
12 or more characters must be backed, URLs must be backed or allowed by a rule, no commitments (refund, job
guarantee, legal), no secrets, no more than 3 emojis, and no near-duplicate of the recent replies (Jaccard ≥ 0.75).

---

## 7. Workers and scheduled jobs

pg-boss stores jobs in PostgreSQL, so jobs survive restarts and the schedules fire once even with several workers.

| Queue | Schedule | Handler | Retries |
|---|---|---|---|
| `social.comment_sync` | every 2 min | `handleCommentSyncJob` → `pollAllActiveSocialChannels` | 2, 30 s backoff, 300 s expiry |
| `comment.engagement` | every 2 min (`cronSweep`) + on demand | `handleCommentEngagementJob` (sync, then Mode 4 follow-ups) | 3, 15 s backoff, DLQ `comment.engagement.dlq` |
| `webhook.outbox` / `webhook.outbox_sweeper` | every minute | Meta webhooks → `ingestAndProcessComment` | 5 |

Both comment sweeps may hit the same channel at the same time; the per-channel advisory lock makes the second one
skip (`sync_already_running_for_channel`). Every job run is recorded in `job_execution_logs` by `jobRunner.js`, and
the worker writes `worker_heartbeats` every 30 s.

---

## 8. Debugging and maintenance

1. **Run the read-only diagnostic** on the machine that has the database:
   `npm run diagnose:comments`. It prints worker heartbeats, every channel's mode and settings, token expiry,
   last sync status and error, status counts, the policy reasons behind the decisions, the latest 20 comments,
   delivery failures and the comment job runs. It only runs SELECT statements, in a read-only session.
2. **Is the worker running?** Check the "SocialManager Worker" window, or `worker_heartbeats.last_heartbeat_at`
   (should be under a minute old). In Analytics, "Never synced" means the worker isn't processing this channel.
3. **Why was a comment not answered?** Open it in the Comment Inbox: the *Agent decision* box shows the decision,
   the reasons and the next attempt. Or run:
   ```sql
   SELECT status, agent_decision, agent_reasons, next_attempt_at, last_error
   FROM social_comments WHERE platform_comment_id = '<id>';
   SELECT event_type, message, metadata_json, created_at
   FROM comment_events WHERE social_comment_id = '<uuid>' ORDER BY created_at;
   ```
4. **Common reasons and fixes**
   - `confidence_below_threshold` → lower the threshold (for example 0.75) or improve the Knowledge Hub.
   - `intent_not_allowed_for_auto:<intent>` → add the intent in Autonomy & Safety.
   - `missing_knowledge:*` (escalated) → add the fact to the Knowledge Hub, or untick "Escalate when the Knowledge Hub lacks an answer".
   - `participant_cooldown_active`, `daily_reply_limit_reached`, `within_quiet_hours` → deferred; they are retried automatically.
   - `comment_too_old` → raise "only reply to comments newer than (hours)".
   - `own_account_reply` → you commented from the channel's own account; test from another account.
   - Draft `failed` + `last_error_kind = auth_expired` → reconnect the YouTube/Instagram account in Channels.
   - Draft `delivery_unconfirmed` → the platform may or may not have published it. Check the thread on the platform first; if the reply is missing, reply on the platform yourself. The app deliberately has no one-click resend for unconfirmed deliveries, so it can never post a duplicate.
5. **Tests**: `npm test` (needs `TEST_DATABASE_URL`). `tests/comment_agent/autonomous_mode4.test.js` covers the whole
   Mode 4 workflow with mocked platforms. Tests never call live APIs.
6. **Live verification** (not automated): see the checklist in §9.

---

## 9. Live verification checklist (real accounts)

The automated tests mock YouTube and Meta. To prove live publishing on your own account:

1. Apply the migration: start the app once (`start.bat`), or run `npm run db:migrate`.
2. Make sure the worker window is running.
3. In Autonomy & Safety for SnehaHarmony: Mode 4, threshold 0.75–0.85, add `positive_feedback`, `general_question`
   and the intents you want; consider unticking "Escalate when the Knowledge Hub lacks an answer".
4. From a **different** Google account, comment on a recent SnehaHarmony video, for example "Beautiful rendition!".
5. Within about 2–4 minutes the comment should appear as `published` in the Inbox, and the reply should be visible on YouTube.
6. If it doesn't, run `npm run diagnose:comments` and look at the reasons (§8).
