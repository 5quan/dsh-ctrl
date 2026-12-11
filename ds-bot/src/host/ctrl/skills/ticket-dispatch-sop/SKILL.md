---
name: ticket-dispatch-sop
description: Standard operating procedure for creating, dispatching, verifying, and closing long-horizon Tickets with deterministic acceptance checks, read_only mandates, model direction routing, and retrospectives.
triggers: ticket, worker, acceptance, mandate, dispatch, 工单, 派工, 验收
directions: coding, research, writing
tags: tickets, worker, acceptance
---

# Ticket Dispatch & Acceptance SOP

Use this SOP when delegating multi-step, slow, or verifiable work to an isolated background Worker.

## 1. Decide: Direct Answer vs. Ticket + Worker
- Answer directly in Chief chat for quick questions, short explanations, or one-step lookups.
- Create a Ticket (`ticket_create`) and dispatch (`ticket_dispatch`) whenever the task involves file edits, test suites, long research, multi-step verification, or background waiting.

## 2. Write Crisp Mandate & Acceptance Criteria
- **`goal`**: State the concrete deliverable, target files/paths, and constraints in one clear paragraph.
- **`mandate`**: Set explicit authorization and safety limits:
  - Investigation/pre-work only → `read_only` (blocks shell/write/outbound tools at registration time).
  - Bounded runs → specify `maxSteps` and `maxTokens` when cost/loop risk exists.
- **`acceptance`**: Prefer deterministic machine checks before human review:
  - `cmd: <test or check command>`
  - `file_nonempty: <relative or absolute path>`
  - `artifact: <optional substring>`
  - Add `reviewer: <rubric>` for independent verification on high-stakes changes, or `human: <what user must sign off>` when business judgment is needed.

## 3. Dispatch with Direction & Skills
- Check `list_bot_models` if task-direction routing is configured, and pass `direction` (`coding`, `research`, `writing`, `fast`, `strong`, `reviewer`) to `ticket_dispatch`.
- Pass `skills` (e.g. `["ticket-dispatch-sop"]`) when the Worker needs specific SOP guidance.
- Always pass a deterministic `idempotency_key` if retrying or guarding against duplicate dispatches.

## 4. Worker Reporting & Closure
- Workers MUST end with structured `ticket_report` (`review`, `waiting_user`, `blocked`, or `failed`); prose alone never updates Ticket status.
- When closing a Ticket via `ticket_update(status="done" | "failed")`, attach `retrospective` if a reusable lesson or project fact emerged.
