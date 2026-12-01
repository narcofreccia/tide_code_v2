import type { ProjectPort } from "@tide/contracts";
import { copyPortUrl, openPortInBrowser, openPortInPreview, portLabel } from "../../lib/portActions.ts";
import { useProjectDeviceLimit } from "../../state/deviceAccess.ts";
import { killProjectPort, PROTECTED_PORT, useProjectPorts } from "../../state/ports.ts";
import { Button } from "../ui/Button.tsx";
import { Popover } from "../ui/Popover.tsx";
import styles from "./ProjectPorts.module.css";

export function PortPill({ projectId, port }: { projectId: string; port: ProjectPort }) {
  const limit = useProjectDeviceLimit(projectId);
  return (
    <Popover
      variant="quiet"
      title={`${port.command} (pid ${port.pid}) · ${port.source}`}
      ariaLabel={`Port ${port.port} ${portLabel(port)}`}
      label={
        <span className={styles.pill}>
          <span className={styles.dot} aria-hidden="true" />:{port.port} <span className={styles.label}>{portLabel(port)}</span>
        </span>
      }
    >
      {(close) => (
        <div className={styles.menu} role="menu" aria-label={`Port ${port.port}`}>
          <Button variant="quiet" role="menuitem" onClick={() => { close(); openPortInPreview(projectId, port); }}>
            Open in Preview
          </Button>
          <Button variant="quiet" role="menuitem" onClick={() => { close(); openPortInBrowser(projectId, port); }}>
            Open in Browser
          </Button>
          <Button variant="quiet" role="menuitem" onClick={() => { close(); void copyPortUrl(projectId, port); }}>
            Copy URL
          </Button>
          <Button
            variant="quiet"
            role="menuitem"
            disabled={limit !== undefined || port.protected === true}
            title={limit ?? (port.protected === true ? PROTECTED_PORT : undefined)}
            onClick={() => { close(); void killProjectPort(projectId, port.pid); }}
          >
            Stop
          </Button>
        </div>
      )}
    </Popover>
  );
}

/** Live listening ports of the project as compact pills; nothing when none are up. */
export function ProjectPorts({ projectId }: { projectId: string }) {
  const ports = useProjectPorts(projectId);
  if (ports.length === 0) return null;
  return (
    <span className={styles.row} aria-label="Live ports">
      {ports.map((port) => (
        <PortPill key={`${port.port}-${port.pid}`} projectId={projectId} port={port} />
      ))}
    </span>
  );
}
