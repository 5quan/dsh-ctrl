---
name: scheduled-routines
description: Design, create, and maintain recurring scheduled tasks and routines (cron, daily, weekly, one-shot) using Chief's schedule tools and isolated Workers with idempotency, timezone safety, and anti-spam rules.
triggers: schedule, cron, 定时, 每日, 每周, routine, reminder, 周报, 提醒
tags: automation, schedules, routines
---

# Scheduled Tasks & Routines SOP

Follow this procedure whenever the user asks for a recurring check, periodic report, or future reminder.

## 1. Check Existing Schedules First (Idempotency)
- Before creating a new schedule or scheduled workflow, list existing tasks (`schedule_list` or `ctrl_workflow_schedule({ action: "list" })`) to avoid duplicates.
- Give each task a short, distinctive `name` / `title` so later edits, pauses, or deletions match unambiguously.

## 2. Choose the Right Execution Layer
- **Lightweight reminder in Chief chat**: use native `schedule_create` with `target: "this_session"` when the task only needs a brief message or quick check in Chief's conversation.
- **Heavy / multi-step / tool-using routine**: prefer `ctrl_workflow_schedule` so each firing spawns an isolated Ticket + background Worker (with explicit `mandate`, `acceptance`, `direction`, and `skills`) instead of bloating Chief's context.

## 3. Timezone & Timing Safety
- Always confirm or pass an explicit IANA timezone (for example `Asia/Shanghai`, falling back to host local timezone) for `daily`, `weekly`, and `cron` schedules.
- For one-shot (`at`) schedules, verify the timestamp is strictly in the future.

## 4. Budget & Anti-Spam Boundaries
- For Worker-backed routines, set explicit `mandate` limits (e.g. `maxSteps: 15, maxTokens: 40000`) and concrete `acceptance` checks (`file_nonempty:` or `artifact:`).
- Do not wake the user on empty no-op sweeps unless the user explicitly requested a heartbeat confirmation.
