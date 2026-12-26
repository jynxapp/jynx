# Jynx for Claude Code

Layer [Jynx](https://getjynx.app) on top of Claude Code so you can leave your desk while your sessions keep working, or keep Jynx beside you without tab-hopping across windows. While you are live in Jynx, Claude Code speaks concise plain-English summaries when tasks wrap up (say "tell me more" for details) and asks permission prompts out loud in your AirPods. Say yes or no and it carries on.

When you are not live, nothing changes: Claude Code asks on screen as it always has.

## Set up

Connect Claude Code to Jynx first (in Jynx: Settings, Agents, +). Then, on your Mac:

```bash
npx jynx-claude-code
```

Start a new Claude Code session afterwards.

To take it out:

```bash
npx jynx-claude-code --remove
```

## What it does

| When | What happens |
| --- | --- |
| Claude Code starts a session | `SessionStart` registers the session cleanly so mid-flight steering, per-session queueing, and live status stay bound to that exact window. |
| You steer Claude Code mid-turn ("Jynx, steer Claude Code to run unit tests first" or `Steer now` in Session Chat) | `PreToolUse` and `PostToolUse` hooks fetch `priority: "steer"` notes (decrypting locally if E2EE is enabled), ack only the delivered steering note, and inject your course-correction immediately without dropping queued follow-ups. |
| A tool call fails mid-run | `PostToolUseFailure` reports the failure cleanly and checks for any steering note so you can redirect the session without walking back to your Mac. |
| Claude Code is about to ask for permission, and you are live | The question is spoken (and queued in the Unified Needs You Triage Queue + MacBook Notch / top-edge dock). "Yes" allows it, "no" refuses it. No clear answer in 90 seconds, and the usual dialog appears. |
| Claude Code pops up a multiple-choice `AskUserQuestion` modal while you are live | Jynx intercepts the modal, reads the question and options in your AirPods (and shows tap buttons on iPhone), and passes your spoken or tapped choice straight back so you never have to walk back to your desk. |
| You answer "no, use pnpm instead" | It is refused, and your words go back to Claude Code as what to do. Any refusal in what you say wins: "don't do it" is never a yes. |
| You answer "yes, and don't ask again" | The same kind of request is allowed for the rest of that session without asking: the same tool, or for a command its first two words ("npm test"). Kept in `~/.jynx/allowed.json`. |
| The request is hard to undo or touches outside your workspace (a delete, a force push, a deploy, `sudo`, out-of-repo edit) | It is asked as a serious question: only "yes, do it" approves, never a nod, and "don't ask again" does not apply. |
| You send Claude Code a prompt | Jynx shows the project as working on the opening words of what you asked, saves a non-destructive pre-turn git checkpoint (`git stash create`), and silently syncs conversational turns and Claude capabilities (models, modes, projects, plugins, hooks, and automations) to Jynx with zero push or TTS interruption. |
| You say "Jynx, stop (project)" | Every tool that session tries is refused and it is told to stop, within about fifteen seconds. It ends when you say "Jynx, carry on", speak to it, or type a new prompt, and by itself after an hour. |
| Claude Code finishes | You hear a clean, speech-scrubbed summary of its last message with matching chime tone and a file/line diff blast-radius digest, if you are live. Say "tell me more" right away for the deeper spoken rundown, or "undo" to roll back to the pre-turn checkpoint. |
| You say "Jynx, tell (project) to also fix the tests" | Queued notes (`priority: "queue"`) run in strict per-session FIFO order via the `asyncRewake: true` background `Listen` hook (and desktop companion runners) for ten minutes after completion. "Jynx, also fix the tests" speaks to whichever session spoke last. |
| Claude Code needs you at the screen | You hear that if you are live, respecting your per-agent/per-session timed mutes and granular event routing rules (`Speak`, `Silent Banner`, `Off`). |
| You are actively typing at your Mac (Auto-Away off or desk active) | Nothing interrupts your phone: local desk presence keeps notifications quiet while you are at the keyboard, then Auto-Away switches Jynx Live in AirPods when you step away or lock your screen. |

Apart from what you said "don't ask again" to, it never approves anything by itself. API keys, tokens, JWTs, private keys, and `.env` / `.ssh` / `secrets.*` diffs are automatically redacted before leaving your Mac, out-of-workspace edits always require explicit confirmation, and pre-turn git checkpoints can be restored anytime via `npx -y getjynx undo`. An error, a timeout or an unclear answer all leave the decision to the dialog on screen, and a rule in your settings that denies a tool still denies it.

Each Claude Code window is its own session, named after its project's folder (or the name you gave it with `/rename`), so two windows are told apart by ear. Renames stay linked in place via `external_id`, synced history keeps up to 60 turns per session for 7 days with hardened secret redaction and optional X25519 + AES-256-GCM E2EE, and all of your existing Claude Code user hooks are preserved intact.

## Flows, Failover, QR Pairing & 100% Local Usage ROI

- **Curated 1-Tap Flow Gallery & Voice Flow Smith:** Install 20+ curated v2 DAG recipes in 1 tap or describe an automation aloud while Live to compile it into an editable v2 DAG Flow. Trigger headless read-only checks overnight (Sleep Focus), run allowlisted scripts via `~/.jynx/flow-allowlist.json` (TTL-enforced `[FLOW_ACTION]`), gate PR actions behind an AirPods or Apple Watch **Voice Gate**, route GitHub/Sentry webhooks as `flow_managed` with zero double-alerting, and share reusable Flows via `jynx://flow/import` (16 KB cap, disabled until reviewed).
- **Automatic Failover & Cross-Agent Handoffs:** Desktop runners automatically perform 2-tier failover on `429` / `529` / quota errors (Tier 1 backup model, Tier 2 cross-harness failover), and you can hand off an active session to another harness anytime via E2EE-safe, atomic single-use handoffs.
- **Native VisionKit QR Pairing & 100% Local `npx getjynx stats`:** Pair in seconds with `npx -y getjynx pair` and the iPhone app's built-in VisionKit QR scanner, and track cross-harness token spend, prompt cache savings, and subscription ROI strictly locally with `npx -y getjynx stats` (`~/.jynx/usage-analytics.json`, `0o600`, never uploaded) alongside the iOS 365-day Aurora heatmap.
