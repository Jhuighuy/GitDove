// @vitest-environment happy-dom
import type { CommitDetails, FileChange, RefsSnapshot } from "@shared/domain";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useRepoUiStore } from "@/stores/repo-ui";
import { CommitPanel } from "./CommitPanel";

const mocks = vi.hoisted(() => ({
  commit: null as unknown,
  refs: null as unknown,
  copy: vi.fn(),
  selectCommit: vi.fn(),
  gitlabHosts: [] as string[],
  probed: [] as string[],
}));

vi.mock("@/lib/api", () => ({
  ApiError: class extends Error {},
  useEvent: () => {},
  api: async (method: string, ...args: unknown[]) => {
    if (method === "repo.refs") return mocks.refs;
    if (method === "web.isGitlab") {
      mocks.probed.push(args[0] as string);
      return mocks.gitlabHosts.includes(args[0] as string);
    }
    if (method === "repo.commitDetails") {
      const c = mocks.commit;
      if (c instanceof Error) throw c;
      return typeof c === "function" ? c() : c;
    }
    throw new Error(`unexpected ${method}`);
  },
}));
vi.mock("../commands", () => ({
  commands: { copy: mocks.copy, selectCommit: mocks.selectCommit },
}));

const repo = "local:/repo";
const HASH = "0123456789abcdef0123456789abcdef01234567";

const file = (path: string, extra: Partial<FileChange> = {}): FileChange => ({
  path,
  oldPath: null,
  kind: "modified",
  additions: 1,
  deletions: 2,
  binary: false,
  ...extra,
});

const details = (extra: Partial<CommitDetails> = {}): CommitDetails => ({
  hash: HASH,
  parents: ["aaaaaaa1111111"],
  author: { name: "Ada Lovelace", email: "ada@example.com", time: 1_700_000_000 },
  committer: { name: "Ada Lovelace", email: "ada@example.com", time: 1_700_000_000 },
  subject: "Add the engine",
  body: "It computes\nBernoulli numbers.",
  files: [
    file("src/engine.ts", { additions: 10, deletions: 3 }),
    file("docs/new.md", { kind: "renamed", oldPath: "docs/old.md", additions: null }),
  ],
  ...extra,
});

const snapshot = (stashes: RefsSnapshot["stashes"] = []): RefsSnapshot => ({
  refs: [],
  stashes,
  remotes: [],
  worktrees: [],
  submodules: [],
  owners: { byRef: {}, people: {}, me: { email: null, name: null } },
});

let root: Root;
let container: HTMLElement;

beforeEach(() => {
  // Gives the virtualized file lists a viewport, so that rows render.
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  mocks.commit = details();
  mocks.refs = snapshot();
  useRepoUiStore.setState({ byRepo: {} });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function render(hash = HASH) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CommitPanel repo={repo} hash={hash} />
      </QueryClientProvider>,
    ),
  );
  await settle();
}

/** Waits for the selection to settle (see `CommitPanel`) and its details to load. */
const settle = async () => {
  await act(async () => new Promise((r) => setTimeout(r, 150)));
  await act(async () => new Promise((r) => setTimeout(r, 0)));
};

const text = () => container.textContent ?? "";
const buttonByText = (t: string) =>
  [...container.querySelectorAll("button")].find((b) => b.textContent === t)!;

it("shows a spinner while loading", async () => {
  mocks.commit = () => new Promise(() => {});
  await render();
  expect(text()).toContain("Loading commit…");
});

it("shows errors and missing commits", async () => {
  mocks.commit = new Error("bad object");
  await render();
  expect(text()).toBe("bad object");
  mocks.commit = null;
  await render("ffff");
  expect(text()).toBe("Commit not found");
});

it("shows the commit message, author and file stats", async () => {
  await render();
  expect(text()).toContain("commit:");
  expect(container.querySelector("h2")?.textContent).toBe("Add the engine");
  expect(container.querySelector("pre")?.textContent).toBe("It computes\nBernoulli numbers.");
  expect(text()).toContain("Ada Lovelace");
  // Hovering the name shows the email.
  const named = [...container.querySelectorAll('[title="Ada Lovelace <ada@example.com>"]')];
  expect(named.map((e) => e.textContent)).toContain("Ada Lovelace");
  expect(text()).toContain("authored ");
  expect(text()).not.toContain("committed by");
  expect(text()).toContain("2 files changed");
  expect(text()).toContain("+10 -5");
  expect(text()).toContain("parent:");
  expect(
    [...container.querySelectorAll("[role=option]")].map((l) => (l as HTMLElement).title),
  ).toEqual(["src/engine.ts", "docs/old.md → docs/new.md"]);
});

it("says how many files a truncated list leaves out", async () => {
  mocks.commit = details({ truncated: true, totalFiles: 12_345 });
  await render();
  expect(text()).toContain("12,345 files changed");
  expect(text()).toContain("…and 12,343 more files");
  mocks.commit = details();
  await render("eeee");
  expect(text()).not.toContain("more files");
});

it("shows a separate committer, merge parents and singular counts", async () => {
  mocks.commit = details({
    body: "",
    parents: ["aaaaaaa1111111", "bbbbbbb2222222"],
    committer: { name: "Bot", email: "bot@example.com", time: 1_700_000_000 },
    files: [file("x")],
  });
  await render();
  expect(container.querySelector("pre")).toBeNull();
  expect(text()).toContain("committed by Bot");
  expect(container.querySelector('span[title="Bot <bot@example.com>"]')?.textContent).toBe("Bot");
  expect(text()).toContain("parents:");
  expect(text()).toContain("1 file changed");
  await act(async () => buttonByText("bbbbbbb").click());
  expect(mocks.selectCommit).toHaveBeenCalledWith(repo, "bbbbbbb2222222");
});

it("keeps the previous commit, dimmed, until the next one loads", async () => {
  await render();
  let release!: () => void;
  mocks.commit = () =>
    new Promise((r) => (release = () => r(details({ hash: "f".repeat(40), subject: "Next" }))));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CommitPanel repo={repo} hash={"f".repeat(40)} />
      </QueryClientProvider>,
    ),
  );
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <CommitPanel repo={repo} hash={HASH} />
      </QueryClientProvider>,
    ),
  );
  await settle();
  // Moving on before the selection settles asks for nothing.
  let asked = 0;
  mocks.commit = () => {
    asked++;
    return new Promise(
      (r) => (release = () => r(details({ hash: "e".repeat(40), subject: "Next" }))),
    );
  };
  for (const h of ["a", "b", "c", "e"]) {
    await act(async () =>
      root.render(
        <QueryClientProvider client={client}>
          <CommitPanel repo={repo} hash={h.repeat(40)} />
        </QueryClientProvider>,
      ),
    );
  }
  expect(container.querySelector("h2")?.textContent).toBe("Add the engine");
  await settle();
  expect(asked).toBe(1);
  expect(container.firstElementChild?.getAttribute("aria-busy")).toBe("true");
  await act(async () => release());
  await settle();
  expect(container.querySelector("h2")?.textContent).toBe("Next");
  expect(container.firstElementChild?.getAttribute("aria-busy")).toBe("false");
});

it("hides parents of root commits", async () => {
  mocks.commit = details({ parents: [] });
  await render();
  expect(text()).not.toContain("parent");
});

it("names stashes and copies the hash", async () => {
  mocks.refs = snapshot([{ index: 0, name: "stash@{0}", hash: HASH, message: "wip", time: 0 }]);
  await render();
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  expect(text()).toContain("stash@{0}");
  expect(text()).not.toContain("commit:");
  // By its message in the stash list, which a rename changes, not its commit's.
  expect(container.querySelector("h2")?.textContent).toBe("wip");
  await act(async () => container.querySelector<HTMLElement>('[title="Copy SHA"]')!.click());
  expect(mocks.copy).toHaveBeenCalledWith(HASH, "Commit SHA copied");
  expect(container.querySelector('[title="Copy SHA"]')?.textContent).toBe("0123456");
});

it("opens file diffs and highlights the open one", async () => {
  await render();
  const rows = () => [...container.querySelectorAll<HTMLElement>("[role=option]")];
  await act(async () => rows()[1]!.click());
  expect(useRepoUiStore.getState().byRepo[repo]?.diff).toEqual({
    kind: "commit",
    hash: HASH,
    path: "docs/new.md",
    oldPath: "docs/old.md",
  });
  expect(rows().map((r) => r.className.includes("bg-selected"))).toEqual([false, true]);
  await act(async () => rows()[0]!.click());
  expect(useRepoUiStore.getState().byRepo[repo]?.diff).toEqual({
    kind: "commit",
    hash: HASH,
    path: "src/engine.ts",
  });
  // A diff of another commit is not highlighted here.
  await act(async () =>
    useRepoUiStore.getState().openDiff(repo, { kind: "commit", hash: "other", path: "x" }),
  );
  expect(rows().some((r) => r.className.includes("bg-selected"))).toBe(false);
});

it("links pull requests and URLs in the message", async () => {
  mocks.refs = {
    ...snapshot(),
    remotes: [{ name: "origin", fetchUrl: "git@github.com:ada/engine.git", pushUrl: "" }],
  };
  mocks.commit = details({
    subject: "Add the engine (#29)",
    body: "See https://example.com/notes.",
  });
  await render();
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  const links = [...container.querySelectorAll("a")].map((a) => [a.textContent, a.href]);
  expect(links).toEqual([
    ["#29", "https://github.com/ada/engine/issues/29"],
    ["https://example.com/notes", "https://example.com/notes"],
  ]);
  expect(container.querySelector("h2")!.textContent).toBe("Add the engine (#29)");
});

it("links merge requests on a self-hosted GitLab, whatever its name", async () => {
  mocks.gitlabHosts = ["https://git.corp.example.com:8443"];
  mocks.refs = {
    ...snapshot(),
    remotes: [
      { name: "origin", fetchUrl: "https://git.corp.example.com:8443/group/repo.git", pushUrl: "" },
    ],
  };
  mocks.commit = details({ subject: "Merge branch 'x' into 'main'", body: "See group/repo!1234" });
  await render();
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  // Asked at the remote's own port.
  expect(mocks.probed).toEqual(["https://git.corp.example.com:8443"]);
  expect([...container.querySelectorAll("a")].map((a) => [a.textContent, a.href])).toEqual([
    ["group/repo!1234", "https://git.corp.example.com:8443/group/repo/-/merge_requests/1234"],
  ]);
  // Hosts known by name are not asked.
  mocks.probed = [];
  mocks.refs = {
    ...snapshot(),
    remotes: [{ name: "origin", fetchUrl: "git@github.com:ada/engine.git", pushUrl: "" }],
  };
  await render();
  expect(mocks.probed).toEqual([]);
});
