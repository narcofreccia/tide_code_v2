import { selectRecentThreads } from "@tide/client";
import type { ProjectPort } from "@tide/contracts";
import { envOfProject } from "../state/environments.ts";
import { useModel } from "../state/model.ts";
import { showToast } from "../state/toast.ts";
import { useUi } from "../state/ui.ts";
import { openPreviewTab } from "../state/workbench.ts";
import { copyText } from "./threadActions.ts";
import { previewUrlFor } from "./previewUrls.ts";

/** The URL a browser on this device uses for the port, rehosted for a remote machine. */
export function portUrl(projectId: string, port: ProjectPort): string {
  return previewUrlFor(envOfProject(projectId), port.port);
}

/** `Web`, `fix-auth`, or the command: what the port is, in one word. */
export function portLabel(port: ProjectPort): string {
  return port.serviceLabel ?? port.branch ?? port.command;
}

/** Opens the port in a Preview tab of its thread (else the project's latest), split view. */
export function openPortInPreview(projectId: string, port: ProjectPort, threadId?: string): void {
  const model = useModel.getState().model;
  const target = threadId ?? port.threadId ?? selectRecentThreads(model, projectId, 1)[0]?.id;
  if (target === undefined) {
    showToast("Open a thread in this project to preview it");
    return;
  }
  const ui = useUi.getState();
  ui.selectThread(target);
  ui.setFocusMode("split");
  openPreviewTab(target, portUrl(projectId, port));
}

export function openPortInBrowser(projectId: string, port: ProjectPort): void {
  window.open(portUrl(projectId, port), "_blank", "noopener,noreferrer");
}

export function copyPortUrl(projectId: string, port: ProjectPort): Promise<void> {
  return copyText(portUrl(projectId, port), "URL");
}
