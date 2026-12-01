import type { ProjectPort } from "@tide/contracts";
import { useModel } from "../../../state/model.ts";
import { useProjectDeviceLimit } from "../../../state/deviceAccess.ts";
import { killProjectPort, PROTECTED_PORT } from "../../../state/ports.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pill } from "../../ui/Pill.tsx";
import styles from "./Run.module.css";

export const OTHER_SERVERS_TITLE = "Listening in this project's repos and worktrees, not started by Run";

const ORIGIN: Record<NonNullable<ProjectPort["origin"]>, { label: string; title: string }> = {
  agent: { label: "agent", title: "Started by a thread's agent" },
  terminal: { label: "terminal", title: "Started in a Tide terminal" },
  outside: { label: "outside Tide", title: "Started outside Tide" },
};

function ServerRow({ projectId, port }: { projectId: string; port: ProjectPort }) {
  const thread = useModel((s) => (port.threadId === undefined ? undefined : s.model.threads[port.threadId]?.title));
  const limit = useProjectDeviceLimit(projectId);
  const origin = port.origin === undefined ? undefined : ORIGIN[port.origin];
  const place = thread ?? port.branch ?? (port.source === "root" ? "main checkout" : undefined);
  return (
    <div className={styles.row} data-port={port.port}>
      <div className={styles.line}>
        <span className={styles.dot} data-state="running" role="img" aria-label="Running" />
        <span className={styles.name} title={`${port.command} (pid ${port.pid})`}>
          {port.command}
        </span>
        {origin === undefined ? null : (
          <Pill size="sm" title={origin.title}>
            {origin.label}
          </Pill>
        )}
        <span className={styles.otherPlace} title={port.cwd}>
          {place}
        </span>
        <span className={styles.ports}>:{port.port}</span>
        {port.protected === true ? (
          <Pill size="sm" title={PROTECTED_PORT}>
            Tide
          </Pill>
        ) : (
          <span className={styles.actions}>
            <Button
              variant="quiet"
              aria-label={`Stop ${port.command} on port ${port.port}`}
              title={limit ?? "Stop"}
              disabled={limit !== undefined}
              onClick={() => void killProjectPort(projectId, port.pid)}
            >
              <Icon name="stop" size={14} />
            </Button>
          </span>
        )}
      </div>
    </div>
  );
}

/** Servers of the project that Run did not start (a terminal, an agent, outside Tide), each with a Stop. */
export function OtherServers({ projectId, ports }: { projectId: string; ports: ProjectPort[] }) {
  if (ports.length === 0) return null;
  return (
    <section className={styles.group} aria-label="Other servers">
      <div className={styles.groupLabel}>
        <span className={styles.groupName} title={OTHER_SERVERS_TITLE}>
          Other servers
        </span>
      </div>
      {ports.map((port) => (
        <ServerRow key={`${port.port}-${port.pid}`} projectId={projectId} port={port} />
      ))}
    </section>
  );
}
