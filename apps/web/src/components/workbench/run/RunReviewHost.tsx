import { useMemo } from "react";
import { createPortal } from "react-dom";
import { stackServices } from "@tide/client";
import { useModel } from "../../../state/model.ts";
import { armPreview, closeReview, useRun, useRunProfiles, type RunReview } from "../../../state/run.ts";
import { LAYER_ATTR } from "../../ui/useAnchoredPanel.ts";
import { PlanPreviewDialog } from "./PlanPreviewDialog.tsx";

function ReviewFor({ projectId, review }: { projectId: string; review: RunReview }) {
  const project = useModel((s) => s.model.projects[projectId]);
  const { repos } = useRunProfiles(projectId);
  const services = useMemo(() => stackServices(repos, project), [repos, project]);
  const threadId = review.threadId;
  return createPortal(
    // a layer: a Popover hosting the Run panel stays open while the dialog is used
    <div {...{ [LAYER_ATTR]: "" }}>
      <PlanPreviewDialog
        key={review.plan.plannedAt}
        projectId={projectId}
        threadId={threadId}
        initialPlan={review.plan}
        initialSelected={review.selected}
        initialPins={review.pins}
        services={services}
        repos={repos}
        onStarted={threadId === undefined ? undefined : () => armPreview(projectId, threadId)}
        onClose={() => closeReview(projectId)}
      />
    </div>,
    document.body,
  );
}

/**
 * The one "Start stack" dialog of the app, mounted once in the shell: every entry point (Run
 * button, panel, Preview menu, project card) opens it through `openReview`.
 */
export function RunReviewHost() {
  const reviews = useRun((s) => s.review);
  const entry = Object.entries(reviews).find(([, r]) => r !== undefined);
  if (entry === undefined || typeof document === "undefined") return null;
  const [projectId, review] = entry;
  return review === undefined ? null : <ReviewFor key={projectId} projectId={projectId} review={review} />;
}
