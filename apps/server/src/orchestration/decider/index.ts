import type { Command, ReadModel } from "@tide/contracts";
import { decideActivity } from "./activities.ts";
import { decideAgent } from "./agent.ts";
import { decideExperts } from "./experts.ts";
import { decideJudge } from "./judge.ts";
import { decidePlan } from "./plans.ts";
import { decideLineage } from "./lineage.ts";
import { decideProject } from "./projects.ts";
import { decideQuota } from "./quota.ts";
import { gateTurns } from "./quotaGate.ts";
import { decideSide } from "./side.ts";
import { decideSteer } from "./steer.ts";
import { decideTask } from "./tasks.ts";
import { decideTeam } from "./team.ts";
import { decideThread } from "./threads.ts";
import { decideTurn } from "./turns.ts";
import { decideVcs, decideWorktreeDetached } from "./vcs.ts";
import { fail, type DecideContext, type DecideResult } from "./types.ts";

export type { DecideContext, DecideDefaults, DecideError, DecideResult } from "./types.ts";
export { planTitle } from "./plans.ts";

/**
 * Pure decision function: (state, command) -> events | rejection.
 * Never touches the store, the clock or the id generator directly.
 */
export function decide(model: ReadModel, command: Command, ctx: DecideContext): DecideResult {
  // R20: whatever opened a turn, a usage quota gets the last word
  return gateTurns(model, command, route(model, command, ctx), ctx);
}

function route(model: ReadModel, command: Command, ctx: DecideContext): DecideResult {
  switch (command.type) {
    case "project.create":
    case "project.update":
    case "project.archive":
    case "project.unarchive":
    case "project.link.add":
    case "project.runStack.set":
    case "project.link.update":
    case "project.link.remove":
      return decideProject(model, command, ctx);

    case "thread.create":
    case "thread.update":
    case "thread.archive":
    case "thread.unarchive":
    case "thread.delete":
    case "thread.board.set":
    case "thread.triage":
    case "thread.limited":
    case "thread.limit-policy":
    case "thread.snooze":
    case "thread.settle":
    case "thread.unsettle":
    case "thread.resume":
    case "pr.watch":
      return decideThread(model, command, ctx);

    case "turn.request":
    case "turn.dequeue":
    case "turn.interrupt":
    case "turn.start":
    case "turn.session":
    case "assistant.append":
    case "assistant.reasoning.append":
    case "usage.report":
    case "turn.settle":
      return decideTurn(model, command, ctx);

    case "turn.steer":
    case "steer.fallback":
    case "turn.edit":
    case "turn.reorder":
    case "turn.promote":
    case "handoff.delivered":
      return decideSteer(model, command, ctx);

    case "thread.fork":
    case "thread.rollback":
    case "rollback.report":
      return decideLineage(model, command, ctx);

    case "thread.side":
      return decideSide(model, command, ctx);

    case "activity.upsert":
    case "approval.respond":
    case "user-input.respond":
      return decideActivity(model, command, ctx);

    case "plan.propose":
    case "plan.progress":
    case "plan.implement":
    case "plan.dismiss":
      return decidePlan(model, command, ctx);

    case "thread.publish":
    case "thread.merge":
    case "merge.report":
    case "worktree.detach":
    case "worktree.attach":
    case "checkpoint.record":
    case "pr.update":
    case "branch.pushed":
      return decideVcs(model, command, ctx);

    case "experts.create":
    case "experts.start":
    case "experts.post":
    case "experts.set-phase":
    case "experts.archive":
    case "experts.expert.status":
      return decideExperts(model, command, ctx);

    case "task.create":
    case "task.update":
    case "task.delete":
    case "task.run-now":
    case "task.fire":
      return decideTask(model, command, ctx);

    case "team.run":
      return decideTeam(model, command, ctx);

    case "worktree.detached":
      return decideWorktreeDetached(model, command, ctx);

    case "experts.finding.post":
    case "experts.message.send":
    case "experts.synthesis.set":
    case "thread.delegate":
      return decideAgent(model, command, ctx);

    case "judge.record":
    case "handoff.refine":
      return decideJudge(model, command, ctx);

    case "quota.set":
    case "quota.lift":
    case "quota.meter":
    case "usage.correct":
      return decideQuota(model, command, ctx);

    default: {
      const _exhaustive: never = command;
      void _exhaustive;
      return fail("invalid-command", "unknown command type");
    }
  }
}
