import { BUNDLED_PROVIDER_KINDS, type AttachmentRef, type DomainEvent, type EventOf, type ImageInput, type Message, type ProviderKind, type RuntimeMode, type StoredImage, type Turn, type UserSettings } from "@tide/contracts";

/** The user settings the decider reads (supplied by the engine from `SettingsStore`). */
export interface DecideDefaults {
  /** default `resume` of a freshly limited thread */
  limitPolicy?: UserSettings["limitPolicy"];
  /** whether a delegate gets its own worktree when the caller does not say */
  worktreeByDefault?: boolean;
  /** model/mode per harness for threads the server builds without an explicit one */
  providerDefaults?: UserSettings["providerDefaults"];
  /**
   * R8: the user-added harness instances (the bundled defaults, id = kind, are implicit). When
   * present, a command naming any other `providerId` is refused; absent (tests) = not checked.
   */
  providerInstances?: { id: string; kind: ProviderKind }[];
  /**
   * R17 C1: what each instance (by registry key) said it can do, from the registry's cached status.
   * An instance missing here is not checked.
   */
  providerCaps?: Record<string, { planMode?: boolean; label?: string }>;
}

export interface DecideContext extends DecideDefaults {
  now: number;
  newId: () => string;
  /** `TIDE_HANDOFF_TOKEN_CAP`: upper bound for a recorded handoff's history (see handoff/select.ts) */
  handoffCap?: number | string | undefined;
}

/** The settings default for the instance (`providerId`) first, then its kind; only where the command named nothing itself. */
export function providerDefault(ctx: DecideContext, provider: ProviderKind, providerId?: string): { model?: string; mode?: RuntimeMode } {
  return (providerId !== undefined ? ctx.providerDefaults?.[providerId] : undefined) ?? ctx.providerDefaults?.[provider] ?? {};
}

const BUNDLED_KINDS: readonly string[] = BUNDLED_PROVIDER_KINDS;

/** R8: the registry key of the instance running a thread (the kind for its default instance). */
export function instanceKey(thread: { provider: ProviderKind; providerId?: string }): string {
  return thread.providerId ?? thread.provider;
}

/** R17 C1: why `instanceId` cannot run plan mode, when its cached caps say so. */
export function planModeProblem(ctx: DecideContext, instanceId: string): string | undefined {
  const caps = ctx.providerCaps?.[instanceId];
  return caps?.planMode === false ? `${caps.label ?? instanceId} does not support plan mode` : undefined;
}

/**
 * R8: the kind of instance `providerId`. A bundled kind is its own default instance; anything
 * else must be a configured instance. undefined kind = not checkable (no instance list given).
 */
export function resolveInstance(ctx: DecideContext, providerId: string): { kind?: ProviderKind } | { error: string } {
  if (BUNDLED_KINDS.includes(providerId)) return { kind: providerId as ProviderKind };
  if (ctx.providerInstances === undefined) return {};
  const found = ctx.providerInstances.find((p) => p.id === providerId);
  return found ? { kind: found.kind } : { error: `unknown provider instance ${providerId}` };
}

export interface DecideError {
  code: string;
  message: string;
}

export type DecideResult =
  | { ok: true; events: DomainEvent[] }
  | { ok: false; error: DecideError };

export const ok = (...events: DomainEvent[]): DecideResult => ({ ok: true, events });
export const fail = (code: string, message: string): DecideResult => ({ ok: false, error: { code, message } });

export const isArchived = (e: { archivedAt?: number }): boolean => e.archivedAt !== undefined;

const IMAGE_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg", "image/gif": "gif", "image/webp": "webp" };

/** File extension for a pasted image's saved copy; an unknown type keeps a neutral `.img`. */
export const imageExt = (mediaType: string): string => IMAGE_EXT[mediaType.toLowerCase()] ?? "img";

/**
 * Attachment metadata kept on a user message (the image bytes ride only on the event; files are on disk).
 * R22: each image also names the copy the provider reactor saves at `.tide/attachments/<messageId>/image-<n>.<ext>`.
 */
export function attachmentsOf(images: StoredImage[] | undefined, files: AttachmentRef[] | undefined, messageId: string): Pick<Message, "attachments"> {
  const list = [
    ...(images ?? []).map((img, i) => {
      const name = `image-${i + 1}.${imageExt(img.mediaType)}`;
      const bytes = "data" in img ? Math.floor((img.data.length * 3) / 4) : (img.bytes ?? 0);
      return { mediaType: img.mediaType, bytes, name, path: `.tide/attachments/${messageId}/${name}`, inline: true };
    }),
    ...(files ?? []).map((f) => ({ mediaType: f.mediaType, bytes: f.bytes, name: f.name, path: f.path, ...(f.lines !== undefined ? { lines: f.lines } : {}) })),
  ];
  return list.length === 0 ? {} : { attachments: list };
}

/** Uploaded files must live under `.tide/attachments/`; anything else is refused so a prompt footer cannot point elsewhere. */
export function badAttachment(files: AttachmentRef[] | undefined): string | undefined {
  for (const f of files ?? []) {
    if (!f.path.startsWith(".tide/attachments/") || f.path.split("/").includes("..")) return `attachment path ${f.path} is outside .tide/attachments/`;
  }
  return undefined;
}

/** Builds the `turn.requested` event that seeds a thread with `text` (and `images`, saved like a pasted image). */
export function turnRequested(
  threadId: string,
  text: string,
  ctx: DecideContext,
  notification?: Message["notification"],
  images?: ImageInput[],
): EventOf<"turn.requested"> {
  const turn: Turn = { id: ctx.newId(), threadId, status: "requested", requestedAt: ctx.now };
  const messageId = ctx.newId();
  const userMessage: Message = {
    id: messageId,
    threadId,
    turnId: turn.id,
    role: "user",
    text,
    ...attachmentsOf(images, undefined, messageId),
    ...(notification !== undefined ? { notification } : {}),
    createdAt: ctx.now,
  };
  return { type: "turn.requested", turn, userMessage, ...(images !== undefined && images.length > 0 ? { images } : {}) };
}
