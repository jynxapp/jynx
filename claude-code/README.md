# Jynx for Claude Code

While you are live in Jynx, Claude Code's "allow this?" prompts are asked in your AirPods. Say yes or no and it carries on. You also hear when it has finished, and Jynx shows which project it is working in.

When you are not live, nothing changes: Claude Code asks on screen as it always has.

## Set up

Connect Claude Code to Jynx first (in the app: Settings, Agents, +). Then, on your Mac:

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
| Claude Code is about to ask for permission, and you are live | The question is spoken. "Yes" allows it, "no" refuses it. No clear answer in 90 seconds, and the usual dialog appears. |
| You answer "no, use pnpm instead" | It is refused, and your words go back to Claude Code as what to do. Any refusal in what you say wins: "don't do it" is never a yes. |
| You answer "yes, and don't ask again" | The same kind of request is allowed for the rest of that session without asking: the same tool, or for a command its first two words ("npm test"). Kept in `~/.jynx/allowed.json`. |
| The request is hard to undo (a delete, a force push, a deploy, `sudo`, sending a message) | It is asked as a serious question: only "yes, do it" approves, never a nod, and "don't ask again" does not apply. |
| You send Claude Code a prompt | Jynx shows the project as working on the opening words of what you asked. |
| You say "Jynx, stop (project)" | Every tool that session tries is refused and it is told to stop, within about fifteen seconds. It ends when you say "Jynx, carry on", speak to it, or type a new prompt, and by itself after an hour. |
| Claude Code finishes | You hear the opening sentence or two of its last message, if you are live. Say "Jynx, read me the details" for all of it. |
| You say "Jynx, tell (project) to also fix the tests" | For ten minutes after it finishes, that becomes its next instruction and it carries on. "Jynx, tell it to..." speaks to whichever spoke last. |
| Claude Code needs you at the screen | You hear that, if you are live. |
| You touched the keyboard or mouse in the last 20 seconds (Mac) | Nothing is spoken: you are at the screen, so the dialog and the reply are in front of you. |

Apart from what you said "don't ask again" to, it never approves anything by itself. An error, a timeout or an unclear answer all leave the decision to the dialog on screen, and a rule in your settings that denies a tool still denies it.

Each Claude Code window is its own session, named after its project's folder (or the name you gave it with `/rename`), so two windows are told apart by ear.
