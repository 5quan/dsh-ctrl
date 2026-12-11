---
name: event-wake-and-prework
description: Configure deterministic Ticket wake_condition rules for Mail/IM/Deadline triggers and format Speculative Pre-Work read-only research reports as One-Click Decision Cards.
triggers: wake_condition, decision card, pre-work, 预调研, 唤醒, 决策卡, 邮件, 外部事件
directions: research
tags: events, prework, decision-cards
---

# Event Wake Rules & Speculative Pre-Work SOP

Use this SOP when configuring deterministic `wake_condition` triggers on a Ticket or executing a `[Speculative Pre-Work]` read-only research task.

## 1. Deterministic `wake_condition` Syntax
Set `wake_condition` on `waiting_user` / `blocked` / `open` Tickets using newline-separated `key: value` directives (or a JSON object):
- `source: mail | im | calendar | github`
- `from: alice@example.com, bob@example.com`
- `subject: Invoice, Review`
- `keyword: approved, LGTM`
- `at: <ISO-8601 timestamp>` or `after: <minutes|hours>` for time-based wakeups

Matching inbound events dispatch straight to the Ticket's Worker without disturbing Chief until milestone completion or human escalation.

## 2. Speculative Pre-Work Output Format
When running under `mandate: "read_only"` for Speculative Pre-Work:
1. Inspect workspace context and query `memory_search` for prior decisions, entities, and lessons.
2. Never attempt file writes, shell commands, or outbound messages.
3. End with `ticket_report({ status: "review", summary })` embedding a concise JSON Decision Card block:

```json
{
  "title": "Short decision title",
  "summary": "Core findings, risks, and relevant history",
  "recommendedOptionId": "opt_a",
  "options": [
    { "id": "opt_a", "label": "Recommended action", "action": "draft_reply", "detail": "Concrete reply or plan" },
    { "id": "opt_b", "label": "Create execution Ticket", "action": "create_ticket", "detail": "Follow-up ticket goal" },
    { "id": "dismiss", "label": "Dismiss", "action": "dismiss" }
  ],
  "evidence": ["chat://... or relative/file:line"]
}
```
