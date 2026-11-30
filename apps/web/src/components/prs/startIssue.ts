import type { Issue, ProviderKind } from "@tide/contracts";
import { createThread } from "../../lib/threadActions.ts";
import { preferredProviderId } from "../../lib/preferredProvider.ts";
import { setDraft } from "../../state/drafts.ts";
import { useProvidersStore } from "../../state/providers.ts";
import { useUi } from "../../state/ui.ts";

const BODY_LIMIT = 6000;

/** The composer prompt that starts work on an issue. */
export function issuePrompt(issue: Pick<Issue, "number" | "title" | "url">, body: string | undefined): string {
  const text = (body ?? "").trim();
  const clipped = text.length > BODY_LIMIT ? `${text.slice(0, BODY_LIMIT).trimEnd()}\n\n[…issue body truncated, full text: ${issue.url}]` : text;
  return [
    `Work on GitHub issue #${issue.number}: ${issue.title}`,
    ...(clipped === "" ? [] : ["", clipped]),
    "",
    `Implement this and keep the change focused. When the work is complete, the pull request should include \`Closes #${issue.number}\`.`,
  ].join("\n");
}

/** A new worktree thread on the preferred harness, its composer seeded with the issue; returns its id. */
export async function startIssueInWorktree(
  entry: { projectId: string; issue: Issue; envId?: string },
  body: string | undefined,
): Promise<string | undefined> {
  const providers = useProvidersStore.getState().providers;
  const id = preferredProviderId(providers);
  const status = providers.find((p) => (p.id || p.kind) === id);
  const kind = (status?.kind ?? id) as ProviderKind;
  const { issue, envId } = entry;
  const threadId = await createThread(entry.projectId, kind, {
    title: `#${issue.number} ${issue.title}`,
    useWorktree: true,
    ...(id !== kind ? { providerId: id } : {}),
    ...(envId === undefined ? {} : { envId }),
  });
  if (threadId === undefined) return undefined;
  setDraft(threadId, { text: issuePrompt(issue, body) });
  useUi.getState().selectThread(threadId);
  return threadId;
}
