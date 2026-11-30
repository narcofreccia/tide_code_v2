import { useEffect, useRef, useState } from "react";
import { DiffEditor, type DiffOnMount } from "@monaco-editor/react";
import { languageForPath, setupMonaco } from "./monacoSetup.ts";
import { preferredTheme, subscribeTheme } from "./themes.ts";
import type { DiffReviewComment } from "../../../state/reviewDrafts.ts";
import { clipExcerpt } from "../../../state/reviewDrafts.ts";
import { ReviewCommentStrip, type CommentDraft } from "../ReviewCommentStrip.tsx";
import styles from "./MonacoDiff.module.css";

setupMonaco();

/** Follows the painted theme: the explicit Settings choice (`data-theme`), else the OS scheme. */
function useThemeName(): string {
  const [name, setName] = useState(preferredTheme);
  useEffect(() => subscribeTheme(() => setName(preferredTheme())), []);
  return name;
}

type DiffEditorInstance = Parameters<DiffOnMount>[0];

/**
 * `@monaco-editor/react` disposes the text models before the diff editor on
 * unmount, which trips Monaco's "TextModel got disposed before DiffEditorWidget
 * model got reset". The library is told to keep its models; this hook detaches
 * them (`setModel(null)`) and only then disposes them. Parent effects clean up
 * before child ones on unmount, so this runs before the library disposes the
 * editor itself.
 */
export function useSafeDiffTeardown(onReady?: (instance: DiffEditorInstance) => () => void): DiffOnMount {
  const editor = useRef<DiffEditorInstance | null>(null);
  const release = useRef<(() => void) | undefined>(undefined);
  useEffect(
    () => () => {
      // listeners, decorations and zones go first: they hold the models
      release.current?.();
      release.current = undefined;
      const current = editor.current;
      editor.current = null;
      if (!current) return;
      const models = current.getModel();
      current.setModel(null);
      models?.original.dispose();
      models?.modified.dispose();
    },
    [],
  );
  return (instance) => {
    editor.current = instance;
    release.current = onReady?.(instance);
  };
}

const GUTTER_GLYPH = 2;
const GUTTER_LINE_NUMBER = 3;

export function MonacoDiff({
  path,
  original,
  modified,
  sideBySide,
  comments,
  onAddComment,
  onUpdateComment,
  onRemoveComment,
}: {
  path: string;
  original: string;
  modified: string;
  sideBySide: boolean;
  comments?: DiffReviewComment[];
  onAddComment?: (draft: CommentDraft & { body: string }) => void;
  onUpdateComment?: (id: string, body: string) => void;
  onRemoveComment?: (id: string) => void;
}) {
  const theme = useThemeName();
  const [draft, setDraft] = useState<CommentDraft | undefined>(undefined);
  const anchor = useRef<number | undefined>(undefined);
  const fileComments = (comments ?? []).filter((c) => c.path === path);
  const marks = useRef<{ update: (list: DiffReviewComment[]) => void } | undefined>(undefined);
  const latest = useRef(fileComments);
  latest.current = fileComments;
  const reviewing = onAddComment !== undefined;

  const onMount = useSafeDiffTeardown(
    reviewing
      ? (instance) => {
          const editor = instance.getModifiedEditor();
          const collection = editor.createDecorationsCollection();
          const update = (list: DiffReviewComment[]): void => {
            collection.set(
              list.map((c) => ({
                range: { startLineNumber: c.startLine, startColumn: 1, endLineNumber: c.endLine, endColumn: 1 },
                options: { isWholeLine: true, glyphMarginClassName: "tide-review-glyph", className: "tide-review-line" },
              })),
            );
          };
          marks.current = { update };
          update(latest.current);
          const click = editor.onMouseDown((e) => {
            const type = e.target.type as number;
            const line = e.target.position?.lineNumber;
            if (line === undefined || (type !== GUTTER_GLYPH && type !== GUTTER_LINE_NUMBER)) return;
            const from = e.event.shiftKey && anchor.current !== undefined ? anchor.current : line;
            anchor.current = from;
            const start = Math.min(from, line);
            const end = Math.max(from, line);
            const model = editor.getModel();
            const lines: string[] = [];
            for (let n = start; n <= end; n++) lines.push(model?.getLineContent(n) ?? "");
            setDraft({ startLine: start, endLine: end, codeExcerpt: clipExcerpt(lines.join("\n")) });
          });
          return () => {
            click.dispose();
            collection.clear();
            marks.current = undefined;
          };
        }
      : undefined,
  );

  useEffect(() => marks.current?.update(fileComments), [comments, path]);
  useEffect(() => {
    setDraft(undefined);
    anchor.current = undefined;
  }, [path]);

  const editor = (
    <DiffEditor
      keepCurrentOriginalModel
      keepCurrentModifiedModel
      onMount={onMount}
      height="100%"
      theme={theme}
      original={original}
      modified={modified}
      language={languageForPath(path)}
      options={{
        readOnly: true,
        originalEditable: false,
        renderSideBySide: sideBySide,
        automaticLayout: true,
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        fontSize: 12,
        renderOverviewRuler: false,
        glyphMargin: reviewing,
      }}
    />
  );
  if (!reviewing) return editor;
  return (
    <div className={styles.wrap}>
      <div className={styles.editor}>{editor}</div>
      <ReviewCommentStrip
        draft={draft}
        onCancel={() => setDraft(undefined)}
        fileComments={fileComments}
        handlers={{
          comments,
          onAddComment: (d) => {
            onAddComment(d);
            setDraft(undefined);
          },
          onUpdateComment,
          onRemoveComment,
        }}
      />
    </div>
  );
}
