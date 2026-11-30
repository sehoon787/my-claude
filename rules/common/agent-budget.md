# Background Agent Budget

A subagent re-reads its whole context on every tool call, so a long-running or polling agent burns tokens fast.

- Past 15M input-side tokens or 90 minutes (`MY_CLAUDE_AGENT_TOKEN_BUDGET`, `MY_CLAUDE_AGENT_MAX_MINUTES`; 0 disables) the agent is told once to write a handoff file and finish its step. Nothing is killed; an optional hard cap (`MY_CLAUDE_AGENT_HARD_BUDGET`, default off) is the only deny.
- Lead: an `[AgentBudget]` notice lists such agents. Check what each is doing, then let it finish, ask for a graceful stop, or `TaskStop` it if it is only polling.
- Continue the work in a fresh agent (sonnet unless the task needs opus) whose prompt is the handoff file.
- Wait on remote jobs with one long Monitor/until-loop shell, not repeated short polls. Never kill remote jobs without the user confirming.
- Executors default to `model: sonnet`. `TaskStop` background agents that finished or are only waiting.
