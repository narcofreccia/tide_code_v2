import { create } from "zustand";
import type { Issue } from "@tide/contracts";
import { call } from "../../state/model.ts";
import { errorText } from "../../lib/dispatchOrToast.ts";
import { callTargets } from "../../lib/envTargets.ts";

/** A listed issue tagged with the environment that answered for it. */
export interface IssueEntry {
  projectId: string;
  issue: Issue;
  /** undefined when the client runs against one server without an environment list */
  envId?: string;
  /** stable across refreshes: env + project + number */
  key: string;
}

export const issueKey = (envId: string | undefined, projectId: string, number: number): string =>
  `${envId ?? ""}|${projectId}|${number}`;

interface IssuesState {
  items: IssueEntry[];
  fetchedAt: number | undefined;
  loading: boolean;
  /** one line per environment that failed */
  errors: string[];
  scope: "open" | "all";
}

export const useIssues = create<IssuesState>(() => ({
  items: [],
  fetchedAt: undefined,
  loading: false,
  errors: [],
  scope: "open",
}));

export function resetIssues(): void {
  useIssues.setState({ items: [], fetchedAt: undefined, loading: false, errors: [], scope: "open" });
}

let generation = 0;

/** `issues.list` on every connected environment, merged. A later call wins over an earlier one still in flight. */
export async function loadIssues(opts: { state?: "open" | "all"; refresh?: boolean } = {}): Promise<void> {
  const scope = opts.state ?? useIssues.getState().scope;
  const mine = ++generation;
  useIssues.setState({ loading: true, scope });
  const params = { state: scope, ...(opts.refresh === true ? { refresh: true } : {}) };
  const results = await Promise.all(
    callTargets().map(async (envId) => {
      try {
        const out = await (envId === undefined ? call("issues.list", params) : call("issues.list", params, { envId }));
        return { envId, out };
      } catch (error) {
        return { envId, error: errorText(error) };
      }
    }),
  );
  if (mine !== generation) return;
  const items: IssueEntry[] = [];
  const errors: string[] = [];
  let fetchedAt: number | undefined;
  for (const result of results) {
    if ("error" in result) {
      errors.push(result.error ?? "unknown error");
      continue;
    }
    const { envId, out } = result;
    fetchedAt = Math.max(fetchedAt ?? 0, out.fetchedAt);
    for (const it of out.items) {
      items.push({
        projectId: it.projectId,
        issue: it.issue,
        ...(envId === undefined ? {} : { envId }),
        key: issueKey(envId, it.projectId, it.issue.number),
      });
    }
  }
  items.sort((a, b) => b.issue.updatedAt - a.issue.updatedAt);
  useIssues.setState({ items, fetchedAt, loading: false, errors });
}
