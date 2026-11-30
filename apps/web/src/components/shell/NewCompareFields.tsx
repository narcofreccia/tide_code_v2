import { useEffect, useRef, useState } from "react";
import type { ProviderKind, RuntimeMode } from "@tide/contracts";
import { newId } from "@tide/contracts";
import { createThread, sendTurn } from "../../lib/threadActions.ts";
import { runOrToast } from "../../lib/dispatchOrToast.ts";
import { instanceLabel, runtimeModeHint, runtimeModeOptions } from "../../lib/vocab.ts";
import { harnessProblem } from "../../lib/providerLogin.ts";
import { isUsable } from "../../lib/preferredProvider.ts";
import { limitModeOptions, modeBlocked, useProjectDeviceLimit } from "../../state/deviceAccess.ts";
import { providerStatus, useProviderRoster } from "../../state/providers.ts";
import { useUi } from "../../state/ui.ts";
import { HarnessFields, draftForProvider } from "../thread/ProviderPicker.tsx";
import { Button } from "../ui/Button.tsx";
import { DialogFrame, FrameField, PrimaryField } from "../ui/DialogFrame.tsx";
import { Select } from "../ui/Select.tsx";
import styles from "./NewThreadPopover.module.css";

export const MIN_CONTENDERS = 2;
export const MAX_CONTENDERS = 4;

interface Contender {
  key: string;
  provider: ProviderKind;
  providerId: string;
  model: string;
}

type Roster = ReturnType<typeof useProviderRoster>["providers"];

function contender(id: string, providers: Roster, model = ""): Contender {
  const { provider, providerId, model: chosen } = draftForProvider(id, providers, model);
  return { key: newId(), provider, providerId, model: chosen };
}

/** The first two logged-in harnesses; the same one twice (two models to pick) when only one is usable. */
function seed(providers: Roster): Contender[] {
  const usable = providers.filter((p) => isUsable(p)).map((p) => p.id || p.kind);
  const first = usable[0] ?? providers[0]?.id ?? "claude";
  return [contender(first, providers), contender(usable[1] ?? first, providers)];
}

/** Compare side of the new-thread form: one prompt raced on 2–4 harnesses or models, each in its own worktree. */
export function NewCompareFields({
  projectId,
  onDone,
  toolbar,
}: {
  projectId: string | undefined;
  onDone: () => void;
  toolbar?: React.ReactNode;
}) {
  const { providers, error: rosterError } = useProviderRoster();
  const [rows, setRows] = useState<Contender[]>(() => seed(providers));
  const touched = useRef(false);
  const [prompt, setPrompt] = useState("");
  const [title, setTitle] = useState("");
  const [mode, setMode] = useState<RuntimeMode | undefined>(undefined);
  const limit = useProjectDeviceLimit(projectId);
  // the roster answers after the first render: until the user edits a row, follow it
  useEffect(() => {
    if (!touched.current && providers.length > 0) setRows(seed(providers));
  }, [providers]);
  const edit = (key: string, patch: Partial<Contender>): void => {
    touched.current = true;
    setRows((prev) => prev.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  };
  const pick = (key: string, patch: Partial<{ provider: ProviderKind; providerId: string; model: string }>): void => {
    edit(key, {
      ...(patch.provider === undefined ? {} : { provider: patch.provider }),
      ...(patch.providerId === undefined ? {} : { providerId: patch.providerId }),
      ...(patch.model === undefined ? {} : { model: patch.model }),
    });
  };
  const problem = rosterError === null
    ? rows
        .map((row) => harnessProblem(providerStatus(providers, row.providerId), instanceLabel(providers, row.providerId)))
        .find((p) => p !== undefined)
    : undefined;
  const effectiveMode = mode ?? "approval-required";
  const limited = modeBlocked(mode, limit);
  const blocked =
    projectId === undefined
      ? "Add a project first"
      : prompt.trim() === ""
        ? "Describe the task to race"
        : (limited ?? problem?.reason);
  const start = (): void => {
    if (blocked !== undefined || projectId === undefined) return;
    const text = prompt.trim();
    const prefix = title.trim();
    const compareGroupId = newId();
    const snapshot = rows;
    onDone();
    runOrToast("Starting the compare", async () => {
      const ids = await Promise.all(
        snapshot.map((row, i) =>
          createThread(projectId, row.provider, {
            title: `${prefix === "" ? "Compare" : prefix} · ${instanceLabel(providers, row.providerId)}${snapshot.length > 1 ? ` ${i + 1}` : ""}`,
            ...(row.model === "" ? {} : { model: row.model }),
            ...(row.providerId === row.provider ? {} : { providerId: row.providerId }),
            ...(mode === undefined ? {} : { mode }),
            useWorktree: true,
            compareGroupId,
          }),
        ),
      );
      useUi.getState().showCompare(compareGroupId);
      await Promise.all(ids.filter((id): id is string => id !== undefined).map((id) => sendTurn(id, text)));
    });
  };
  return (
    <DialogFrame
      heading={`Race ${rows.length} harnesses on one task`}
      {...(toolbar === undefined ? {} : { toolbar })}
      outcome="Each contender gets its own worktree and the same first message; compare the results side by side and keep the winner."
      primaryLabel={`Start compare (${rows.length})`}
      onPrimary={start}
      blockedReason={blocked}
      onCancel={onDone}
    >
      <PrimaryField
        label="Task"
        ariaLabel="Compare prompt"
        multiline
        placeholder="Add rate limiting to the public API"
        value={prompt}
        onChange={setPrompt}
      />
      <div className={styles.rows}>
        <FrameField label="Title prefix" caption="Optional. Each thread adds its harness.">
          <input
            className={styles.input}
            aria-label="Compare title prefix"
            placeholder="Rate limiting"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </FrameField>
        {rows.map((row, i) => (
          <FrameField key={row.key} label={`Contender ${i + 1}`}>
            <div className={styles.contender}>
              <HarnessFields
                layout="inline"
                name={`Contender ${i + 1}`}
                provider={row.provider}
                providerId={row.providerId}
                model={row.model}
                onChange={(patch) => pick(row.key, patch)}
                instances="all"
              />
              {rows.length > MIN_CONTENDERS ? (
                <Button
                  variant="quiet"
                  aria-label={`Remove contender ${i + 1}`}
                  onClick={() => {
                    touched.current = true;
                    setRows((prev) => prev.filter((r) => r.key !== row.key));
                  }}
                >
                  Remove
                </Button>
              ) : null}
            </div>
          </FrameField>
        ))}
        {rows.length < MAX_CONTENDERS ? (
          <Button
            variant="quiet"
            onClick={() => {
              touched.current = true;
              const last = rows[rows.length - 1];
              setRows((prev) => [...prev, contender(last?.providerId ?? "claude", providers)]);
            }}
          >
            + Add contender
          </Button>
        ) : null}
        <FrameField label="Permissions" caption={runtimeModeHint(effectiveMode, rows[0]?.provider ?? "claude")}>
          <Select
            label="Compare permissions"
            value={effectiveMode}
            options={limitModeOptions(runtimeModeOptions(rows[0]?.provider ?? "claude"), limit)}
            onSelect={(next) => setMode(next)}
            variant="field"
            size="md"
            className={styles.narrow}
          />
        </FrameField>
      </div>
    </DialogFrame>
  );
}
