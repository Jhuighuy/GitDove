import { buildPatch, hunkPatch } from "@shared/diff/patch";
import { type Range, wordDiff, type WordDiff } from "@shared/diff/words";
import type { DiffTarget, FileDiff, RepoId } from "@shared/domain";
import { IconCode, IconLayoutColumns, IconLayoutRows, IconPhoto, IconX } from "@tabler/icons-react";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import { useTheme } from "next-themes";
import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { basename, dirname, shortHash } from "@/lib/format";
import { useDiff } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { BusyHint } from "@/components/busy";
import { useBusy, writeProps } from "@/stores/busy";
import { type DiffMode, useLayout, useRepoUiStore } from "@/stores/repo-ui";
import { useSettings } from "@/stores/settings";
import { commands } from "../commands";
import type { ThemeName } from "./highlight-protocol";
import { type DocHighlighter, tokenStyle, useHighlighter } from "./highlight";
import {
  type Conflict,
  type ConflictChoice,
  type ConflictPart,
  resolvePatch,
} from "@shared/diff/conflicts";
import { copiedText, type TextPoint } from "./copy";
import { ImageDiff } from "./ImageDiff";
import { stepTarget, useSiblingFiles } from "./targets";
import { buildModel, type DiffModel, isChange, type Line, MAX_TEXT, type Row } from "./model";
import { type DiffViewId, fileKind, viewFor } from "./views";

/** A line's height for the diff font size: 20 px at the default 12 px. */
const lineHeightFor = (fontSize: number) => Math.round((fontSize * 5) / 3);
const HUNK_HEIGHT = 28;
const CONFLICT_HEIGHT = 26;
/** Rows rendered (and highlighted) beyond each edge of the view. */
const OVERSCAN = 30;
/** How far, in pixels, the pointer can move during a click on a line's text. */
const CLICK_SLOP = 4;

interface PatchAction {
  readonly label: string;
  readonly reverse: boolean;
  readonly cached: boolean;
  readonly destructive: boolean;
}

/**
 * Hunk and line actions. A rename has none: its patch moves the file between
 * paths, so applying part of it in reverse would undo the whole rename.
 */
const actionsFor = (target: DiffTarget, what: "Hunk" | "Lines"): PatchAction[] => {
  if (target.kind !== "unstaged" && target.oldPath) return [];
  return target.kind === "unstaged" && !target.untracked
    ? [
        { label: `Discard ${what}`, reverse: true, cached: false, destructive: true },
        { label: `Stage ${what}`, reverse: false, cached: true, destructive: false },
      ]
    : target.kind === "staged"
      ? [{ label: `Unstage ${what}`, reverse: true, cached: true, destructive: false }]
      : [];
};

const EMPTY_SELECTION: ReadonlySet<number> = new Set();

/** Whether Escape belongs to a field being typed in (a slider does not count). */
const isTextEntry = (el: EventTarget | null) =>
  el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && el.type !== "range");

/** Whether a key press belongs to a slider, menu, dialog or popup, which handles arrows itself. */
const ownsArrows = (el: EventTarget | null) =>
  el instanceof HTMLInputElement ||
  (el instanceof Element && el.closest("[role=menu],[role=dialog],[role=listbox]") !== null);

/** Why the hunks and lines of a diff cannot be staged, unstaged or discarded. */
const READ_ONLY: Record<NonNullable<FileDiff["readOnly"]>, string> = {
  conflict: "Resolve the conflicts, then mark the file resolved.",
  submodule: "Submodule changes are staged as a whole.",
  encoding: "The file is not UTF-8 text: stage or discard it as a whole.",
};

export function DiffView({ repo, target }: { repo: RepoId; target: DiffTarget }) {
  const kind = useMemo(() => fileKind(target.path), [target.path]);
  const view = useLayout((s) => viewFor(kind, s.diffViews));
  const setView = useLayout((s) => s.setDiffView);
  const textual = view === "diff";
  const { data, error, isPending, isPlaceholderData, isFetching } = useDiff(
    repo,
    textual ? target : null,
  );
  const tabSize = useSettings((s) => s.tabSize);
  const model = useMemo(() => (data ? buildModel(data, tabSize) : null), [data, tabSize]);
  const mode = useLayout((s) => s.diffMode);
  const setMode = useLayout((s) => s.setDiffMode);
  const close = () => useRepoUiStore.getState().openDiff(repo, null);
  const targetKey = JSON.stringify(target);
  // While another target's diff loads, the previous one stays on screen: nothing may act on it.
  const current = !!data && !isPlaceholderData && data.path === target.path;

  // Selected line ids, for line-level staging. A new diff, or another view, starts afresh.
  const [selection, setSelection] = useState(EMPTY_SELECTION);
  const [selectionOf, setSelectionOf] = useState({ model, textual, targetKey });
  if (
    selectionOf.model !== model ||
    selectionOf.textual !== textual ||
    selectionOf.targetKey !== targetKey
  ) {
    setSelectionOf({ model, textual, targetKey });
    setSelection(EMPTY_SELECTION);
  }

  // Up and down step through the files of the list this diff was opened from.
  const siblings = useSiblingFiles(repo, target);
  const step = (by: number) => {
    const next = stepTarget(siblings.files, siblings.source, target, by);
    if (next) useRepoUiStore.getState().openDiff(repo, next);
  };

  // Every repository tab stays mounted; only the visible one's diff takes keys.
  const rootRef = useRef<HTMLDivElement>(null);
  const onKey = useEffectEvent((e: KeyboardEvent) => {
    if (isTextEntry(e.target) || rootRef.current?.closest("[hidden]")) return;
    if (e.key === "Escape") {
      if (selection.size > 0) setSelection(EMPTY_SELECTION);
      else close();
    } else if (
      (e.key === "ArrowDown" || e.key === "ArrowUp") &&
      !e.defaultPrevented &&
      !(e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) &&
      !ownsArrows(e.target)
    ) {
      e.preventDefault();
      step(e.key === "ArrowDown" ? 1 : -1);
    }
  });
  useEffect(() => {
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Staging and discarding wait while another operation runs, and until the diff they act on is
  // up to date: a patch built from an outdated diff could apply to the wrong lines.
  const busy = useBusy(repo);
  const [applying, setApplying] = useState(false);
  const write =
    !busy && (applying || isFetching)
      ? { disabled: true, title: "Wait for the diff to refresh." }
      : writeProps(busy);
  const readOnly = current ? data.readOnly : undefined;
  const hunkActions = current && !readOnly ? actionsFor(target, "Hunk") : [];
  const lineActions = current && !readOnly ? actionsFor(target, "Lines") : [];
  // A conflicted file's working tree diff: its blocks of conflict markers can be resolved.
  const conflicted = readOnly === "conflict" && target.kind === "unstaged";
  const conflicts = conflicted && model ? model.conflicts : [];

  // `applyPatch` refreshes the working tree's diffs, this one included, before it returns.
  const apply = async (a: PatchAction, patch: string, onApplied?: () => void) => {
    setApplying(true);
    try {
      const applied = await commands.applyPatch(
        repo,
        a.label,
        patch,
        { cached: a.cached, reverse: a.reverse },
        target.path,
      );
      if (applied.ok) onApplied?.();
    } finally {
      setApplying(false);
    }
  };

  const applyHunk = (hunk: number, a: PatchAction) => {
    if (!model || !current) return;
    void apply(a, hunkPatch(model.diff, hunk, a.reverse));
  };

  const resolve = (label: string, choices: Parameters<typeof resolvePatch>[1]) => {
    if (!model || !current) return;
    const patch = resolvePatch(model.diff, choices);
    if (!patch) return;
    setApplying(true);
    void commands
      .resolveConflicts(repo, label, patch, target.path)
      .finally(() => setApplying(false));
  };
  const resolveOne = (c: Conflict, choice: ConflictChoice) =>
    resolve(CHOICES[choice].done, [{ conflict: c, choice }]);
  const resolveAll = (choice: ConflictChoice) =>
    resolve(
      CHOICES[choice].done,
      conflicts.map((conflict) => ({ conflict, choice })),
    );
  const markResolved = async () => {
    const path = target.path;
    const r = await commands.markResolved(repo, path);
    // The file has no unstaged changes left: show what will be committed.
    if (r.ok) useRepoUiStore.getState().openDiff(repo, { kind: "staged", path });
  };

  const applyLines = (a: PatchAction) => {
    if (!model || !current) return;
    const patch = buildPatch(
      model.diff,
      (h, i) => selection.has(model.hunkStart[h]! + i),
      a.reverse,
    );
    // The selection stays until the patch applied, so that a failure does not lose it.
    if (patch) void apply(a, patch, () => setSelection(EMPTY_SELECTION));
  };

  return (
    <div ref={rootRef} className="flex h-full min-w-0 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b px-3">
        <span className="min-w-0 truncate text-[13px]">
          {dirname(target.path) && (
            <span className="text-muted-foreground">{dirname(target.path)}/</span>
          )}
          <span className="font-medium">{basename(target.path)}</span>
        </span>
        <span className="text-muted-foreground bg-muted shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium uppercase">
          {target.kind !== "commit"
            ? target.kind
            : target.base === undefined
              ? shortHash(target.hash)
              : `${shortHash(target.base)}..${shortHash(target.hash)}`}
        </span>
        {textual && (isPending || isPlaceholderData) && <Spinner className="size-3.5" />}
        {textual && readOnly && !conflicted && (
          <span className="text-muted-foreground shrink-0 text-[11px]" title={READ_ONLY[readOnly]}>
            Read-only
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {textual && conflicted && (
            <ConflictBar
              count={conflicts.length}
              complete={!model?.diff.truncated}
              onAll={resolveAll}
              onResolved={() => void markResolved()}
              write={write}
            />
          )}
          {textual && selection.size > 0 && (
            <SelectionBar
              count={selection.size}
              actions={lineActions}
              onAction={applyLines}
              write={write}
            />
          )}
          {kind.views.length > 1 && (
            <ViewToggle views={kind.views} view={view} setView={(v) => setView(kind.id, v)} />
          )}
          <ModeToggle mode={mode} setMode={setMode} textual={textual} />
          <Button variant="ghost" size="icon-xs" onClick={close} title="Close (Esc)">
            <IconX />
          </Button>
        </span>
      </div>
      {textual ? (
        <TextDiff
          error={error}
          model={model}
          targetKey={current ? targetKey : null}
          mode={mode}
          actions={hunkActions}
          onAction={applyHunk}
          onResolve={conflicted ? resolveOne : null}
          write={write}
          selectable={lineActions.length > 0}
          selection={selection}
          setSelection={setSelection}
        />
      ) : (
        <ImageDiff repo={repo} target={target} mime={kind.mime!} mode={mode} />
      )}
    </div>
  );
}

type WriteProps = ReturnType<typeof writeProps>;

function SelectionBar({
  count,
  actions,
  onAction,
  write,
}: Readonly<{
  count: number;
  actions: PatchAction[];
  onAction: (a: PatchAction) => void;
  write: WriteProps;
}>) {
  return (
    <>
      <span className="text-muted-foreground mr-1 text-[11px]">
        {count} {count === 1 ? "line" : "lines"} selected
      </span>
      <BusyHint reason={write.title} className="gap-1">
        {actions.map((a) => (
          <Button
            key={a.label}
            size="xs"
            variant={a.destructive ? "destructive" : "secondary"}
            className="h-6 rounded-md px-2 text-[11px]"
            disabled={write.disabled}
            onClick={() => onAction(a)}
          >
            {a.label}
          </Button>
        ))}
      </BusyHint>
      <span className="bg-border mx-1 h-4 w-px" />
    </>
  );
}

/** Conflict resolutions: what a button says, and what the change is called once made. */
const CHOICES: Record<ConflictChoice, { label: string; all: string; done: string }> = {
  current: {
    label: "Accept Current",
    all: "Accept All Current",
    done: "Accepted current change",
  },
  incoming: {
    label: "Accept Incoming",
    all: "Accept All Incoming",
    done: "Accepted incoming change",
  },
  both: { label: "Accept Both", all: "Accept All Both", done: "Accepted both changes" },
};

/**
 * Header actions on a conflicted file: resolve every block one way, or mark it resolved. The count
 * of a truncated diff is only a lower bound: blocks past the cut are not seen.
 */
function ConflictBar({
  count,
  complete,
  onAll,
  onResolved,
  write,
}: Readonly<{
  count: number;
  complete: boolean;
  onAll: (choice: ConflictChoice) => void;
  onResolved: () => void;
  write: WriteProps;
}>) {
  const resolved = complete && count === 0;
  const counted = `${count}${complete ? "" : "+"} ${count === 1 && complete ? "conflict" : "conflicts"}`;
  return (
    <>
      <span
        className={cn("mr-1 text-[11px]", resolved ? "text-muted-foreground" : "text-destructive")}
        title={complete ? READ_ONLY.conflict : "The file is too large to find every conflict."}
      >
        {resolved ? "No conflicts left" : count === 0 ? "Conflicts not counted" : counted}
      </span>
      <BusyHint reason={write.title} className="gap-1">
        {count > 1 &&
          (["current", "incoming"] as const).map((choice) => (
            <Button
              key={choice}
              size="xs"
              variant="secondary"
              className="h-6 rounded-md px-2 text-[11px]"
              disabled={write.disabled}
              onClick={() => onAll(choice)}
            >
              {CHOICES[choice].all}
            </Button>
          ))}
        <Button
          size="xs"
          variant={resolved ? "default" : "secondary"}
          className="h-6 rounded-md px-2 text-[11px]"
          disabled={write.disabled}
          title={resolved ? undefined : "Stage the file as it is, conflict markers included"}
          onClick={onResolved}
        >
          Mark Resolved
        </Button>
      </BusyHint>
      <span className="bg-border mx-1 h-4 w-px" />
    </>
  );
}

type DiffBodyProps = Parameters<typeof DiffBody>[0];

/** Where a drag over line numbers started, and the selection it adds to. */
type Drag = { readonly anchor: number; readonly base: ReadonlySet<number> } | null;

function TextDiff({
  error,
  model,
  ...body
}: Readonly<Omit<DiffBodyProps, "model"> & { error: Error | null; model: DiffModel | null }>) {
  if (error) return <div className="text-destructive p-4 text-sm">{error.message}</div>;
  if (!model) return null;
  if (model.diff.binary)
    return <div className="text-muted-foreground p-6 text-sm">Binary file — no textual diff.</div>;
  if (model.diff.hunks.length === 0)
    return <div className="text-muted-foreground p-6 text-sm">{emptyMessage(model.diff)}</div>;
  return <DiffBody model={model} {...body} />;
}

const emptyMessage = (diff: FileDiff) =>
  diff.created
    ? "Empty file added."
    : diff.deleted
      ? "Empty file deleted."
      : diff.oldPath !== null && diff.oldPath !== diff.path
        ? "Renamed without changes."
        : "No changes.";

const VIEWS: Record<DiffViewId, { title: string; icon: React.ReactNode }> = {
  diff: { title: "Text diff", icon: <IconCode /> },
  image: { title: "Image", icon: <IconPhoto /> },
};

function Segmented<T extends string>({
  items,
  value,
  onChange,
}: Readonly<{
  items: readonly { value: T; title: string; icon: React.ReactNode }[];
  value: T;
  onChange: (value: T) => void;
}>) {
  return (
    <span className="flex items-center rounded-md border p-px">
      {items.map((item) => (
        <Button
          key={item.value}
          variant="ghost"
          size="icon-xs"
          title={item.title}
          aria-label={item.title}
          aria-pressed={value === item.value}
          className={cn("rounded-sm", value === item.value && "bg-muted text-foreground")}
          onClick={() => onChange(item.value)}
        >
          {item.icon}
        </Button>
      ))}
    </span>
  );
}

function ViewToggle({
  views,
  view,
  setView,
}: Readonly<{
  views: readonly DiffViewId[];
  view: DiffViewId;
  setView: (v: DiffViewId) => void;
}>) {
  return (
    <Segmented
      items={views.map((v) => ({ value: v, ...VIEWS[v] }))}
      value={view}
      onChange={setView}
    />
  );
}

function ModeToggle({
  mode,
  setMode,
  textual,
}: Readonly<{
  mode: DiffMode;
  setMode: (m: DiffMode) => void;
  textual: boolean;
}>) {
  return (
    <Segmented
      items={[
        { value: "unified", title: textual ? "Unified view" : "Swipe", icon: <IconLayoutRows /> },
        {
          value: "split",
          title: textual ? "Split view" : "Side by side",
          icon: <IconLayoutColumns />,
        },
      ]}
      value={mode}
      onChange={setMode}
    />
  );
}

function DiffBody({
  model,
  targetKey,
  mode,
  actions,
  onAction,
  onResolve,
  write,
  selectable: canSelect,
  selection,
  setSelection,
}: {
  model: DiffModel;
  /** Key of the target `model` is the diff of, or null while it is another target's. */
  targetKey: string | null;
  mode: DiffMode;
  actions: PatchAction[];
  onAction: (hunk: number, a: PatchAction) => void;
  /** Resolves a block of conflict markers, when they can be. */
  onResolve: ((c: Conflict, choice: ConflictChoice) => void) | null;
  write: WriteProps;
  selectable: boolean;
  selection: ReadonlySet<number>;
  setSelection: (s: ReadonlySet<number>) => void;
}) {
  const rows = mode === "split" ? model.split : model.unified;
  const fontSize = useSettings((s) => s.codeFontSize);
  const lineHeight = lineHeightFor(fontSize);
  const scrollRef = useRef<HTMLDivElement>(null);
  // The last hunk of a truncated diff may be incomplete: it gets no actions.
  const lockedHunk = model.diff.truncated ? model.diff.hunks.length - 1 : -1;
  const hunkActions = (hunk: number) => (hunk === lockedHunk ? [] : actions);
  const selectable = (l: Line) => canSelect && isChange(l) && l.hunk !== lockedHunk;

  // Another file's diff starts at the top left.
  const shownTarget = useRef(targetKey);
  useLayoutEffect(() => {
    if (targetKey === null || targetKey === shownTarget.current) return;
    shownTarget.current = targetKey;
    const scroller = scrollRef.current;
    if (scroller) {
      scroller.scrollTop = 0;
      scroller.scrollLeft = 0;
      scroller.style.removeProperty("--sx");
    }
    for (const bar of barRefs) if (bar.current) bar.current.scrollLeft = 0;
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey]);
  // The rows a text selection starts and ends in stay mounted while they scroll away: the
  // selection would lose an end if its row were removed.
  const keptRows = useRef<readonly (number | null)[]>([]);
  useEffect(() => {
    keptRows.current = [];
  }, [rows]);
  useEffect(() => {
    const rowOf = (node: Node | null) => {
      const el = node instanceof Element ? node : node?.parentElement;
      const row = el?.closest<HTMLElement>("[data-row]");
      return row ? Number(row.dataset.row) : null;
    };
    const onChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !scrollRef.current?.contains(sel.anchorNode)) {
        keptRows.current = [];
        return;
      }
      // An end whose row is gone anyway keeps the row it was last in.
      const [anchor, focus] = keptRows.current;
      keptRows.current = [
        rowOf(sel.anchorNode) ?? anchor ?? null,
        rowOf(sel.focusNode) ?? focus ?? null,
      ];
    };
    document.addEventListener("selectionchange", onChange);
    return () => document.removeEventListener("selectionchange", onChange);
  }, []);
  // Keys name what a row shows. The virtualizer recomputes sizes when this function changes, but
  // not when only `estimateSize` does: rows of the same count with hunks elsewhere would keep
  // stale heights.
  const getItemKey = useCallback(
    (i: number) => {
      const row = rows[i]!;
      return row.type === "hunk"
        ? `h${row.hunk}`
        : row.type === "conflict"
          ? `c${row.conflict}`
          : row.type === "line"
            ? row.id
            : `${row.left}:${row.right}`;
    },
    [rows],
  );
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    getItemKey,
    estimateSize: (i) => rowHeight(rows[i]!.type, lineHeight),
    overscan: OVERSCAN,
    rangeExtractor: (range) => {
      const indexes = defaultRangeExtractor(range);
      const kept = keptRows.current.filter(
        (r): r is number => r !== null && r < range.count && !indexes.includes(r),
      );
      if (kept.length === 0) return indexes;
      return [...new Set([...indexes, ...kept])].toSorted((x, y) => x - y);
    },
  });
  // Rows keep their measured sizes until told otherwise, whatever `estimateSize` says now: a new
  // font size changes them all.
  const measuredFor = useRef(lineHeight);
  useLayoutEffect(() => {
    if (measuredFor.current === lineHeight) return;
    measuredFor.current = lineHeight;
    virtualizer.measure();
  }, [virtualizer, lineHeight]);
  const items = virtualizer.getVirtualItems();

  const { resolvedTheme } = useTheme();
  const theme: ThemeName = useSettings((s) =>
    resolvedTheme === "light" ? s.syntaxThemeLight : s.syntaxThemeDark,
  );
  const hl = useHighlighter(model);

  // Highlight what is on screen (plus overscan), lazily; rows kept mounted off screen are not.
  const visible = virtualizer.range;
  const first = visible ? Math.max(visible.startIndex - OVERSCAN, 0) : 0;
  const last = visible ? Math.min(visible.endIndex + OVERSCAN, rows.length - 1) : -1;
  useEffect(() => {
    if (!hl) return;
    const lo: [number, number] = [Infinity, Infinity];
    const hi: [number, number] = [-1, -1];
    const add = (id: number) => {
      const l = model.lines[id];
      if (!l || l.sideIndex < 0) return;
      lo[l.side] = Math.min(lo[l.side], l.sideIndex);
      hi[l.side] = Math.max(hi[l.side], l.sideIndex);
    };
    for (let i = first; i <= last; i++) {
      const row = rows[i]!;
      if (row.type === "line") add(row.id);
      else if (row.type === "split") {
        add(row.left);
        add(row.right);
      }
    }
    hl.ensure(theme, 0, lo[0], hi[0]);
    hl.ensure(theme, 1, lo[1], hi[1]);
  }, [hl, theme, model, rows, first, last]);

  // Word-level emphasis, computed for visible pairs on demand.
  const words = useMemo(() => {
    const cache = new Map<number, WordDiff | null>();
    return (l: Line): readonly Range[] | null => {
      if (l.pair < 0) return null;
      const del = l.kind === "del" ? l : model.lines[l.pair]!;
      let d = cache.get(del.id);
      if (d === undefined) {
        d = wordDiff(del.text, model.lines[del.pair]!.text);
        cache.set(del.id, d);
      }
      return d ? (l.kind === "del" ? d.del : d.add) : null;
    };
  }, [model]);

  const ctx: CellContext = {
    model,
    hl,
    version: hl?.version ?? 0,
    theme,
    words,
    selection,
    selectable,
  };
  const dragRef = useRef<Drag>(null);
  /** The last click that selected a line from its text, and what it replaced. */
  const lastClick = useRef<{ id: number; selection: ReadonlySet<number>; drag: Drag } | null>(null);
  // Line ids mean other lines in a new diff.
  useEffect(() => {
    dragRef.current = null;
    pending.current = null;
    lastClick.current = null;
  }, [model]);

  const lineAt = (e: React.MouseEvent): number | null => {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-line]");
    return el ? Number(el.dataset.line) : null;
  };
  const rangeSelection = (anchor: number, id: number, base: ReadonlySet<number>) => {
    const next = new Set(base);
    const kind = model.lines[anchor]!.kind;
    for (let i = Math.min(anchor, id); i <= Math.max(anchor, id); i++) {
      const l = model.lines[i]!;
      // In split view a drag stays within its column.
      if (selectable(l) && (mode === "unified" || l.kind === kind)) next.add(i);
    }
    return next;
  };
  /** Line selection: a click selects a line, shift extends it, the platform key toggles. */
  const pressLine = (e: React.MouseEvent, id: number) => {
    const anchor = dragRef.current?.anchor;
    if (e.shiftKey && anchor !== undefined && model.lines[anchor]) {
      setSelection(rangeSelection(anchor, id, EMPTY_SELECTION));
      dragRef.current = { anchor, base: EMPTY_SELECTION };
    } else if (e.metaKey || e.ctrlKey) {
      const next = new Set(selection);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      setSelection(next);
      dragRef.current = { anchor: id, base: next };
    } else {
      setSelection(selection.size === 1 && selection.has(id) ? EMPTY_SELECTION : new Set([id]));
      dragRef.current = { anchor: id, base: EMPTY_SELECTION };
    }
  };
  // A press on the text starts a text selection; a single click there (a release on the same
  // line, without dragging), a press with a modifier, or a press on the line numbers selects lines.
  // The pointer tells a click from a drag: a click inside selected text collapses the selection
  // only after mouseup.
  const pending = useRef<{ id: number; x: number; y: number } | null>(null);
  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    // A text selection stays within the column it starts in.
    const side = target.closest<HTMLElement>("[data-side]")?.dataset.side;
    if (side) scrollRef.current?.setAttribute("data-select-side", side);
    else scrollRef.current?.removeAttribute("data-select-side");

    pending.current = null;
    if (!canSelect) return;
    const id = lineAt(e);
    // The first click of a double click on text selected the line; the word is what is meant.
    const click = lastClick.current;
    lastClick.current = null;
    if (e.detail === 2 && click?.id === id) {
      setSelection(click.selection);
      dragRef.current = click.drag;
      return;
    }
    if (id === null || !selectable(model.lines[id]!)) {
      if (id !== null) setSelection(EMPTY_SELECTION);
      return;
    }
    const modifier = e.shiftKey || e.metaKey || e.ctrlKey;
    if (!modifier && !target.closest("[data-gutter]")) {
      pending.current = { id, x: e.clientX, y: e.clientY };
      return;
    }
    e.preventDefault();
    pressLine(e, id);
    dragging.current = true;
  };
  const onMouseUp = (e: React.MouseEvent) => {
    const press = pending.current;
    pending.current = null;
    if (e.button !== 0 || e.detail !== 1 || !press) return;
    const moved = Math.hypot(e.clientX - press.x, e.clientY - press.y);
    if (lineAt(e) !== press.id || moved >= CLICK_SLOP) return;
    lastClick.current = { id: press.id, selection, drag: dragRef.current };
    pressLine(e, press.id);
  };
  const dragging = useRef(false);
  useEffect(() => {
    const up = () => (dragging.current = false);
    window.addEventListener("mouseup", up);
    return () => window.removeEventListener("mouseup", up);
  }, []);
  const onMouseMove = (e: React.MouseEvent) => {
    const drag = dragRef.current;
    if (!dragging.current || !drag || !(e.buttons & 1)) return;
    const id = lineAt(e);
    if (id === null || id === drag.anchor) return;
    setSelection(rangeSelection(drag.anchor, id, drag.base));
  };

  // Copying takes the selected text from the diff rather than the page: rows scrolled out of
  // view are not in the page, and line numbers and signs are not part of the text.
  const copyRef = useRef<(e: ClipboardEvent) => void>(null);
  copyRef.current = (e) => {
    const sel = window.getSelection();
    const scroller = scrollRef.current;
    if (!sel || sel.isCollapsed || !sel.rangeCount || !scroller) return;
    const range = sel.getRangeAt(0);
    if (!scroller.contains(range.commonAncestorContainer)) return;
    const start = textPoint(range.startContainer, range.startOffset, false);
    const end = textPoint(range.endContainer, range.endOffset, true);
    if (!start || !end) return;
    const side = scroller.dataset.selectSide === "1" ? 1 : 0;
    e.preventDefault();
    e.clipboardData?.setData("text/plain", copiedText(model, rows, start, end, side));
  };
  useEffect(() => {
    const onCopy = (e: ClipboardEvent) => copyRef.current?.(e);
    document.addEventListener("copy", onCopy);
    return () => document.removeEventListener("copy", onCopy);
  }, []);

  // Split view: both columns scroll horizontally together, driven by the bars below.
  const barRefs = [useRef<HTMLDivElement>(null), useRef<HTMLDivElement>(null)];
  const syncBars = (from: number) => {
    const x = barRefs[from]!.current!.scrollLeft;
    const other = barRefs[1 - from]!.current!;
    if (other.scrollLeft !== x) other.scrollLeft = x;
    scrollRef.current?.style.setProperty("--sx", `${x}px`);
  };
  const onWheel = (e: React.WheelEvent) => {
    if (mode === "split" && Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      barRefs[0]!.current!.scrollLeft += e.deltaX;
    }
  };

  const textWidth = `${model.width}ch`;
  const gutterWidth = `${model.gutter + 2}ch`;

  return (
    <>
      <div
        ref={scrollRef}
        className={cn(
          "min-h-0 flex-1 font-mono [contain:strict]",
          // The other column's text is unselectable; these outrank its own `select-text`.
          "[&[data-select-side='0']_[data-side='1']_[data-text]]:select-none",
          "[&[data-select-side='1']_[data-side='0']_[data-text]]:select-none",
          mode === "split" ? "overflow-x-hidden overflow-y-auto" : "overflow-auto",
        )}
        onMouseDown={onMouseDown}
        onMouseMove={onMouseMove}
        onMouseUp={onMouseUp}
        onWheel={onWheel}
        style={
          {
            fontSize,
            tabSize: model.tabSize,
            "--line-height": `${lineHeight}px`,
          } as React.CSSProperties
        }
      >
        <div
          style={{
            height: virtualizer.getTotalSize(),
            minWidth:
              mode === "unified" ? `calc(${textWidth} + ${model.gutter * 2 + 6}ch + 2rem)` : 0,
            position: "relative",
          }}
        >
          {items.map((v) => {
            const row = rows[v.index]!;
            const style = { transform: `translateY(${v.start}px)`, height: v.size };
            if (row.type === "hunk") {
              return (
                <div
                  key={v.key}
                  data-row={v.index}
                  style={style}
                  className="bg-muted/40 text-muted-foreground absolute top-0 left-0 flex w-full items-center gap-2 border-y px-3"
                >
                  <span className="truncate">{model.diff.hunks[row.hunk]!.header}</span>
                  <span className="sticky right-2 ml-auto flex gap-1" title={write.title}>
                    {hunkActions(row.hunk).map((a) => (
                      <Button
                        key={a.label}
                        size="xs"
                        variant={a.destructive ? "destructive" : "secondary"}
                        className="h-5 rounded-md px-2 font-sans text-[11px]"
                        disabled={write.disabled}
                        onClick={() => onAction(row.hunk, a)}
                      >
                        {a.label}
                      </Button>
                    ))}
                  </span>
                </div>
              );
            }
            if (row.type === "conflict") {
              return (
                <ConflictRow
                  key={v.key}
                  row={v.index}
                  style={style}
                  conflict={model.conflicts[row.conflict]!}
                  onResolve={onResolve}
                  write={write}
                />
              );
            }
            if (row.type === "line") {
              return <UnifiedLine key={v.key} row={v.index} style={style} id={row.id} ctx={ctx} />;
            }
            return (
              <div
                key={v.key}
                data-row={v.index}
                style={style}
                className="absolute top-0 left-0 flex w-full"
              >
                <SplitCell id={row.left} side={0} ctx={ctx} />
                <div className="bg-border w-px shrink-0" />
                <SplitCell id={row.right} side={1} ctx={ctx} />
              </div>
            );
          })}
        </div>
      </div>
      {mode === "split" && (
        <div className="flex shrink-0 font-mono" style={{ fontSize }}>
          {[0, 1].map((i) => (
            <div
              key={i}
              ref={barRefs[i]}
              className="h-2.5 flex-1 overflow-x-auto overflow-y-hidden"
              onScroll={() => syncBars(i)}
            >
              <div style={{ width: `calc(${textWidth} + ${gutterWidth} + 3rem)`, height: 1 }} />
            </div>
          ))}
        </div>
      )}
      {model.diff.truncated && (
        <div className="text-muted-foreground border-t p-3 font-sans text-xs">
          Diff truncated — file is too large.
        </div>
      )}
    </>
  );
}

const rowHeight = (type: Row["type"], lineHeight: number) =>
  type === "hunk" ? HUNK_HEIGHT : type === "conflict" ? CONFLICT_HEIGHT : lineHeight;

/** The actions above a block of conflict markers, as in VS Code. */
function ConflictRow({
  row,
  style,
  conflict,
  onResolve,
  write,
}: {
  row: number;
  style: React.CSSProperties;
  conflict: Conflict;
  onResolve: ((c: Conflict, choice: ConflictChoice) => void) | null;
  write: WriteProps;
}) {
  const titles: Record<ConflictChoice, string> = {
    current: `Keep ${conflict.current || "the current change"}`,
    incoming: `Keep ${conflict.incoming || "the incoming change"}`,
    both: "Keep both, current first",
  };
  return (
    <div
      data-row={row}
      style={style}
      className="absolute top-0 left-0 flex w-full items-end px-3 pb-0.5 font-sans"
    >
      <span className="sticky left-3 flex items-center gap-1" title={write.title}>
        {onResolve &&
          (["current", "incoming", "both"] as const).map((choice) => (
            <Button
              key={choice}
              size="xs"
              variant="ghost"
              className={cn(
                "h-5 rounded-md px-1.5 text-[11px]",
                CONFLICT_STYLE[choice === "both" ? "marker" : choice].button,
              )}
              disabled={write.disabled}
              title={titles[choice]}
              onClick={() => onResolve(conflict, choice)}
            >
              {CHOICES[choice].label}
            </Button>
          ))}
      </span>
    </div>
  );
}

/** Colors of the parts of a block of conflict markers: current green, incoming blue. */
const CONFLICT_STYLE: Record<ConflictPart, { line: string; button: string }> = {
  marker: { line: "bg-muted text-muted-foreground", button: "text-foreground" },
  current: { line: "bg-success/12", button: "text-success hover:text-success" },
  base: { line: "bg-muted/50", button: "" },
  incoming: { line: "bg-info/15", button: "text-info hover:text-info" },
};

interface CellContext {
  readonly model: DiffModel;
  readonly hl: DocHighlighter | null;
  /**
   * The highlighter's version: the cells read its tokens, which change while it stays the same
   * object, so this is what tells (memoized) cells to render again.
   */
  readonly version: number;
  readonly theme: ThemeName;
  readonly words: (l: Line) => readonly Range[] | null;
  readonly selection: ReadonlySet<number>;
  readonly selectable: (l: Line) => boolean;
}

const GUTTER = "text-muted-foreground/70 shrink-0 pr-2 text-right select-none";

/**
 * Where a DOM selection boundary falls in the diff's text. A boundary outside a line's text
 * (on its line numbers, say) counts as that line's start, or its end for the selection's end.
 */
const textPoint = (node: Node, offset: number, isEnd: boolean): TextPoint | null => {
  const el = node instanceof Element ? node : node.parentElement;
  const row = el?.closest<HTMLElement>("[data-row]");
  if (!el || !row) return null;
  const text = el.closest<HTMLElement>("[data-text]");
  if (!text) return { row: Number(row.dataset.row), offset: isEnd ? Infinity : 0 };
  const before = document.createRange();
  before.selectNodeContents(text);
  before.setEnd(node, offset);
  return { row: Number(row.dataset.row), offset: before.toString().length };
};

const lineBg = (l: Line, selected: boolean) =>
  selected
    ? "bg-selected"
    : l.conflict
      ? CONFLICT_STYLE[l.conflict].line
      : l.kind === "add"
        ? "bg-success/12"
        : l.kind === "del"
          ? "bg-destructive/12"
          : undefined;

const emphasisClass = (l: Line) =>
  l.kind === "add" ? "rounded-[2px] bg-success/30" : "rounded-[2px] bg-destructive/30";

function Sign({ l, selected, selectable }: { l: Line; selected: boolean; selectable: boolean }) {
  return (
    <span
      data-gutter
      className={cn(
        "w-4 shrink-0 text-center select-none",
        l.kind === "add" && "text-success",
        l.kind === "del" && "text-destructive",
        selected && "bg-primary text-primary-foreground",
        selectable && !selected && "group-hover/line:bg-primary/30",
      )}
    >
      {l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}
    </span>
  );
}

function Text({ l, ctx }: { l: Line; ctx: CellContext }) {
  // The highlighter's tokens are a cache that fills in while it stays the same object, so its
  // calls must not be memoized; `ctx.version` changing renders this again.
  "use no memo";
  if (l.kind === "meta") return <span className="text-muted-foreground italic">{l.text}</span>;
  const tokens = ctx.hl?.tokens(ctx.theme, l.side, l.sideIndex) ?? null;
  const emph = ctx.words(l);
  if (l.text.length <= MAX_TEXT) {
    return <LineText text={l.text} tokens={tokens} emph={emph} emphClass={emphasisClass(l)} />;
  }
  // Rendering megabytes of a minified line would freeze the view.
  return (
    <>
      <LineText
        text={l.text.slice(0, MAX_TEXT)}
        tokens={tokens}
        emph={emph}
        emphClass={emphasisClass(l)}
      />
      <span className="text-muted-foreground font-sans italic select-none">
        {` … ${(l.text.length - MAX_TEXT).toLocaleString()} more characters`}
      </span>
    </>
  );
}

function UnifiedLine({
  id,
  row,
  style,
  ctx,
}: {
  id: number;
  row: number;
  style: React.CSSProperties;
  ctx: CellContext;
}) {
  const l = ctx.model.lines[id]!;
  const selected = ctx.selection.has(id);
  const gutter = { width: `${ctx.model.gutter + 1}ch` };
  return (
    <div
      data-line={id}
      data-row={row}
      style={style}
      className={cn(
        "group/line absolute top-0 left-0 flex w-full items-center leading-(--line-height) whitespace-pre",
        lineBg(l, selected),
        ctx.selectable(l) && "cursor-pointer",
      )}
    >
      <span data-gutter className={GUTTER} style={gutter}>
        {l.oldNo ?? ""}
      </span>
      <span data-gutter className={GUTTER} style={gutter}>
        {l.newNo ?? ""}
      </span>
      <Sign l={l} selected={selected} selectable={ctx.selectable(l)} />
      <span data-text className="pr-4 select-text">
        <Text l={l} ctx={ctx} />
      </span>
    </div>
  );
}

function SplitCell({ id, side, ctx }: { id: number; side: 0 | 1; ctx: CellContext }) {
  if (id < 0) return <div className="bg-muted/30 min-w-0 flex-1" />;
  const l = ctx.model.lines[id]!;
  const selected = ctx.selection.has(id);
  const no = side === 0 ? l.oldNo : l.newNo;
  return (
    <div
      data-line={id}
      data-side={side}
      className={cn(
        "group/line flex min-w-0 flex-1 items-center leading-(--line-height) whitespace-pre",
        lineBg(l, selected),
        ctx.selectable(l) && "cursor-pointer",
      )}
    >
      <span data-gutter className={GUTTER} style={{ width: `${ctx.model.gutter + 2}ch` }}>
        {no ?? ""}
      </span>
      <Sign l={l} selected={selected} selectable={ctx.selectable(l)} />
      <span className="min-w-0 flex-1 overflow-hidden">
        <span
          data-text
          className="block pr-4 select-text [transform:translateX(calc(-1*var(--sx,0px)))]"
        >
          <Text l={l} ctx={ctx} />
        </span>
      </span>
    </div>
  );
}

const NO_TOKENS = new Uint32Array(0);

/** Line text split into syntax tokens and word-level emphasis. */
const LineText = memo(
  function LineText({
    text,
    tokens,
    emph,
    emphClass,
  }: {
    text: string;
    tokens: Uint32Array | null;
    emph: readonly Range[] | null;
    emphClass: string;
  }) {
    if (!tokens?.length && !emph?.length) return text;
    const tk = tokens ?? NO_TOKENS;
    const em = emph ?? [];
    const out: React.ReactNode[] = [];
    let t = 0;
    let e = 0;
    for (let pos = 0; pos < text.length;) {
      while (t < tk.length && tk[t]! <= pos) t += 2;
      while (e < em.length && em[e]![1] <= pos) e++;
      const inEmph = e < em.length && em[e]![0] <= pos;
      let end = text.length;
      if (t < tk.length) end = Math.min(end, tk[t]!);
      if (e < em.length) end = Math.min(end, inEmph ? em[e]![1] : em[e]![0]);
      out.push(
        <span
          key={pos}
          style={t < tk.length ? tokenStyle(tk[t + 1]!) : undefined}
          className={inEmph ? emphClass : undefined}
        >
          {text.slice(pos, end)}
        </span>,
      );
      pos = end;
    }
    return out;
  },
  (a, b) =>
    a.text === b.text &&
    a.emph === b.emph &&
    a.emphClass === b.emphClass &&
    a.tokens?.buffer === b.tokens?.buffer &&
    a.tokens?.byteOffset === b.tokens?.byteOffset &&
    a.tokens?.length === b.tokens?.length,
);
