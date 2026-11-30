import { useEffect, useRef, useState } from "react";
import { call, useModel } from "../../../state/model.ts";
import { envOfThread } from "../../../state/environments.ts";
import { getDraft, setDraft } from "../../../state/drafts.ts";
import { envOpt } from "../../fleet/envView.ts";
import { envHttpOrigin } from "../../../lib/envOrigin.ts";
import { errorText } from "../../../lib/dispatchOrToast.ts";
import { formatInspectedElement, parseInspectedElement } from "./inspectPrompt.ts";
import { openPreviewTab } from "../../../state/workbench.ts";
import { usePreviewReload } from "../../../state/runCheckouts.ts";
import { RunPanel } from "../run/RunPanel.tsx";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import styles from "./Preview.module.css";

/** Full rights for a dev server on another origin; never `allow-same-origin` on Tide's own. */
export function previewSandbox(url: string): string {
  const base = "allow-scripts allow-forms allow-popups allow-modals";
  try {
    const sameOrigin = typeof window !== "undefined" && new URL(url, window.location.href).origin === window.location.origin;
    return sameOrigin ? base : `${base} allow-same-origin`;
  } catch {
    return base;
  }
}

/** Accepts `localhost:5173` and friends; the iframe needs a scheme. */
export function normalizePreviewUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

/** The numeric port of a dev-server URL, or undefined when it has none (a default 80/443 is not proxied). */
export function previewPort(url: string): number | undefined {
  try {
    const port = Number(new URL(url).port);
    return Number.isInteger(port) && port > 0 ? port : undefined;
  } catch {
    return undefined;
  }
}

/** `<server origin><pathPrefix><path of the page>`, with the inspect flags when the page should load them. */
export function proxiedPreviewUrl(origin: string, pathPrefix: string, url: string, inspectNonce?: string): string {
  const page = new URL(url);
  const params = new URLSearchParams(page.search);
  if (inspectNonce !== undefined) {
    params.set("__tide_inspect", "1");
    params.set("__tide_nonce", inspectNonce);
  }
  const query = params.toString();
  return `${origin}${pathPrefix}${page.pathname.replace(/^\//, "")}${query === "" ? "" : `?${query}`}${page.hash}`;
}

function newInspectNonce(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

interface Grant {
  pathPrefix: string;
}

/**
 * Proxy + Inspect state of one preview. Proxy routes the iframe through the server so a page that
 * forbids framing still loads; Inspect needs it, because the server injects the picker script.
 */
function useInspect(threadId: string, url: string, iframe: React.RefObject<HTMLIFrameElement | null>, reload: number) {
  const port = previewPort(url);
  const [proxied, setProxied] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [inspectLoaded, setInspectLoaded] = useState(false);
  const [grant, setGrant] = useState<Grant | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [added, setAdded] = useState(false);
  const nonce = useRef(newInspectNonce()).current;

  useEffect(() => {
    if (!proxied || port === undefined) return;
    let alive = true;
    setGrant(undefined);
    call("preview.ticket", { port }, envOpt(envOfThread(threadId)))
      .then((result) => {
        if (alive) {
          setGrant({ pathPrefix: result.pathPrefix });
          setError(undefined);
        }
      })
      .catch((e: unknown) => {
        if (!alive) return;
        setError(`Proxy unavailable: ${errorText(e)}`);
        setProxied(false);
        setInspecting(false);
        setInspectLoaded(false);
      });
    return () => {
      alive = false;
    };
  }, [proxied, port, threadId, reload]);

  useEffect(() => {
    if (!inspectLoaded) return;
    const onMessage = (event: MessageEvent): void => {
      const data: unknown = event.data;
      if (event.source === null || event.source !== iframe.current?.contentWindow) return;
      if (typeof data !== "object" || data === null || (data as { nonce?: unknown }).nonce !== nonce) return;
      const { type, element } = data as { type?: unknown; element?: unknown };
      if (type === "tide:inspect-paused") setInspecting(false);
      if (type !== "tide:inspect-select") return;
      const picked = parseInspectedElement(element);
      if (picked === undefined) return;
      const prev = getDraft(threadId)?.text ?? "";
      setDraft(threadId, { text: [prev.trimEnd(), formatInspectedElement(picked, url)].filter((t) => t !== "").join("\n\n") });
      setAdded(true);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [inspectLoaded, iframe, nonce, threadId, url]);

  useEffect(() => {
    if (!added) return;
    const timer = setTimeout(() => setAdded(false), 2500);
    return () => clearTimeout(timer);
  }, [added]);

  const sendToggle = (active: boolean): void =>
    iframe.current?.contentWindow?.postMessage({ type: "tide:inspect-toggle", nonce, active }, "*");
  const toggleProxy = (): void => {
    setError(undefined);
    if (proxied) {
      setProxied(false);
      setInspecting(false);
      setInspectLoaded(false);
      setGrant(undefined);
    } else setProxied(true);
  };
  const toggleInspect = (): void => {
    setError(undefined);
    const next = !inspecting;
    setInspecting(next);
    if (next) {
      setProxied(true);
      if (inspectLoaded) sendToggle(true);
      else setInspectLoaded(true);
    } else if (inspectLoaded) sendToggle(false);
  };
  const origin = envHttpOrigin(envOfThread(threadId));
  const src =
    proxied && grant !== undefined && origin !== undefined
      ? proxiedPreviewUrl(origin, grant.pathPrefix, url, inspectLoaded ? nonce : undefined)
      : proxied
        ? undefined
        : url;
  return { port, proxied, inspecting, src, error, added, toggleProxy, toggleInspect };
}

/** A dev server in the workbench: URL bar, reload, Proxy and Inspect, open in the browser. */
export function PreviewTab({ threadId, url }: { threadId: string; url: string }) {
  const [draft, setDraft] = useState(url);
  const [nonce, setNonce] = useState(0);
  useEffect(() => setDraft(url), [url]);
  const frame = useRef<HTMLIFrameElement>(null);
  // a Run stack checkout switch reloads the page once the restarted service is up again
  const reloads = nonce + usePreviewReload(threadId);
  const inspect = useInspect(threadId, url, frame, reloads);
  const noPort = "Needs a URL with a port, such as localhost:5173";
  const projectId = useModel((s) => s.model.threads[threadId]?.projectId);

  return (
    <div className={styles.preview}>
      {projectId === undefined ? null : <RunPanel projectId={projectId} threadId={threadId} variant="strip" />}
      <form
        className={styles.bar}
        onSubmit={(e) => {
          e.preventDefault();
          const next = normalizePreviewUrl(draft);
          if (next === "") return;
          if (next === url) setNonce((n) => n + 1);
          else openPreviewTab(threadId, next);
        }}
      >
        <Button variant="quiet" type="button" title="Reload" aria-label="Reload preview" onClick={() => setNonce((n) => n + 1)}>
          <Icon name="refresh" size={14} />
        </Button>
        <input
          className={styles.url}
          aria-label="Preview URL"
          value={draft}
          spellCheck={false}
          onChange={(e) => setDraft(e.target.value)}
        />
        <Button
          variant="quiet"
          type="button"
          aria-pressed={inspect.proxied}
          disabled={inspect.port === undefined}
          title={inspect.port === undefined ? noPort : "Load the page through the Tide server, for apps that refuse to be framed"}
          onClick={inspect.toggleProxy}
        >
          Proxy
        </Button>
        <Button
          variant="quiet"
          type="button"
          aria-pressed={inspect.inspecting}
          disabled={inspect.port === undefined}
          title={inspect.port === undefined ? noPort : "Pick an element and add it to the composer (Esc to stop)"}
          onClick={inspect.toggleInspect}
        >
          Inspect
        </Button>
        <a className={styles.external} href={url} target="_blank" rel="noreferrer">
          Open in browser
          <Icon name="external" size={12} />
        </a>
      </form>
      {inspect.error === undefined ? null : (
        <p className={styles.notice} role="alert">
          {inspect.error}
        </p>
      )}
      {inspect.added ? (
        <p className={styles.notice} role="status">
          Element added to composer
        </p>
      ) : null}
      {inspect.src === undefined ? (
        <div className={styles.frame} role="status">
          <p className={styles.notice}>Opening the proxy…</p>
        </div>
      ) : (
        <iframe
          ref={frame}
          key={`${inspect.src}#${reloads}`}
          className={styles.frame}
          title="Preview"
          src={inspect.src}
          sandbox={previewSandbox(inspect.src)}
        />
      )}
    </div>
  );
}
