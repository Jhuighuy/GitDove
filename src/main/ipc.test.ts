import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { RepoLocation } from "@shared/domain";
import { IPC_CANCEL, IPC_INVOKE, type RpcResult } from "@shared/ipc";
import type { WebContents } from "electron";
import { Effect, Exit, Layer, ManagedRuntime } from "effect";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CommandError,
  InvalidInputError,
  NotARepositoryError,
  RepoNotOpenError,
  StaleGraphError,
} from "./exec/errors";
import { type Host, Hosts, LOCAL_HOST } from "./exec/hosts";
import { spawn } from "./exec/spawn";
import type { Repository } from "./git/repository";
import { RepoSettings, Repos } from "./services";

const electron = vi.hoisted(() => ({
  app: { getVersion: () => "1.2.3" },
  BrowserWindow: { fromWebContents: vi.fn((): object | null => null) },
  dialog: {
    showOpenDialog: vi.fn(
      async (..._args: unknown[]): Promise<{ canceled: boolean; filePaths: string[] }> => ({
        canceled: false,
        filePaths: ["/picked"],
      }),
    ),
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  shell: {
    showItemInFolder: vi.fn(),
    openPath: vi.fn(async () => ""),
    openExternal: vi.fn(async () => {}),
  },
}));
vi.mock("electron", () => electron);
const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("electron-log/main", () => ({ default: log }));
const state = vi.hoisted(() => ({
  loadState: vi.fn(),
  saveState: vi.fn(),
  loadSettings: vi.fn(() => ({ terminal: "" })),
  updateSettings: vi.fn((patch: object) => ({ terminal: "", ...patch })),
}));
vi.mock("./state", () => state);
const updater = vi.hoisted(() => ({
  status: vi.fn(() => ({ kind: "idle" })),
  check: vi.fn(async () => {}),
  install: vi.fn(),
}));
vi.mock("./updater", () => ({ updater }));
const avatars = vi.hoisted(() => ({ isGitlab: vi.fn() }));
vi.mock("./avatars", () => avatars);
/** Terminal launchers are faked; everything else really runs. */
const terminals = vi.hoisted(() => ({
  /** Programs that are "not installed". */
  missing: new Set<string>(),
  /** Programs that are installed but cannot be started. */
  denied: new Set<string>(),
  /** Programs that fail, with this error output (for those that are waited for). */
  failing: new Map<string, string>(),
  spawn: vi.fn((file: string, _args: unknown, options: { stdio?: unknown }) => {
    const stderr = new EventEmitter();
    const child = Object.assign(new EventEmitter(), { unref: terminals.unref, stderr });
    const fail = terminals.missing.has(file)
      ? "ENOENT"
      : terminals.denied.has(file)
        ? "EACCES"
        : null;
    setImmediate(() => {
      if (fail) {
        child.emit("error", Object.assign(new Error(`spawn ${file} ${fail}`), { code: fail }));
        return;
      }
      child.emit("spawn");
      // Waited for: exits at once.
      if (Array.isArray(options.stdio)) {
        const error = terminals.failing.get(file);
        if (error) stderr.emit("data", Buffer.from(`${error}\n`));
        child.emit("close", error ? 1 : 0);
      }
    });
    return child;
  }),
  unref: vi.fn(),
}));
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const launchers = [
    "osascript",
    "cmd.exe",
    "x-terminal-emulator",
    "gnome-terminal",
    "ptyxis",
    "konsole",
    "xfce4-terminal",
    "xterm",
    "my-term",
    "open",
    "ghostty",
  ];
  return {
    ...real,
    spawn: (file: string, ...rest: unknown[]) =>
      launchers.includes(file)
        ? terminals.spawn(file, rest[0], rest[1] as { stdio?: unknown })
        : (real.spawn as (...a: unknown[]) => unknown)(file, ...rest),
  };
});

const { Caller, handlers, registerIpc } = await import("./ipc");

// ---------------------------------------------------------------------------
// Fake services
// ---------------------------------------------------------------------------

/** A repository whose methods echo their name and arguments. */
const fakeRepo = (location: RepoLocation, workTree = location.path) => {
  const fixed = {
    id:
      location.kind === "local"
        ? `local:${location.path}`
        : `ssh://${location.host}${location.path}`,
    location,
    workTree,
    setHiddenRefs: vi.fn(),
  };
  return new Proxy(fixed, {
    get: (target, prop) =>
      prop in target
        ? target[prop as keyof typeof target]
        : (...args: unknown[]) => Effect.succeed({ method: prop, args }),
  }) as unknown as Repository & typeof fixed;
};

const services = {
  repo: fakeRepo({ kind: "local", path: "/work/repo" }),
  getRepo: null as null | ((id: string) => Effect.Effect<Repository>),
  hosts: new Map<string, Host>(),
  connected: [] as string[],
  hidden: new Map<string, readonly string[]>(),
  /** Owners repositories were opened or used for. */
  owners: [] as number[],
};

/** A host that runs scripts with the local `/bin/sh` and records programs. */
const shellHost = (id: string) => {
  const execs: [string, readonly string[]][] = [];
  const shOptions: unknown[] = [];
  const host: Host = {
    id,
    kind: id === LOCAL_HOST ? "local" : "ssh",
    exec: (program, args) => {
      execs.push([program, args]);
      return Effect.succeed({ stdout: Buffer.alloc(0), stderr: "", exitCode: 0, truncated: false });
    },
    sh: (script, options) => {
      shOptions.push(options);
      return spawn("/bin/sh", ["-c", script], { cwd: options?.cwd });
    },
  };
  return Object.assign(host, { execs, shOptions });
};

const layer = Layer.mergeAll(
  Layer.succeed(Repos, {
    open: (location, owner) =>
      Effect.sync(() => {
        services.owners.push(owner);
        return fakeRepo(location);
      }),
    get: (id, owner) => {
      services.owners.push(owner);
      return services.getRepo ? services.getRepo(id) : Effect.succeed(services.repo);
    },
    release: (id, owner) =>
      Effect.sync(() => void services.connected.push(`close ${id} by ${owner}`)),
    releaseAll: (owner) => Effect.sync(() => void services.connected.push(`release ${owner}`)),
    setVisible: (id, owner, visible) =>
      Effect.sync(
        () => void services.connected.push(`${visible ? "show" : "hide"} ${id} by ${owner}`),
      ),
  }),
  Layer.succeed(Hosts, {
    get: (id) => {
      let h = services.hosts.get(id);
      if (!h) services.hosts.set(id, (h = shellHost(id)));
      return h;
    },
    configuredSshHosts: Effect.succeed(["fedora", "box"]),
    connect: (id) => Effect.sync(() => void services.connected.push(id)),
  }),
  Layer.succeed(RepoSettings, {
    hidden: (id) => services.hidden.get(id) ?? [],
    setHidden: (id, hidden) => void services.hidden.set(id, hidden),
  }),
);
const runtime = ManagedRuntime.make(layer);

type AnyHandler = (
  ...args: unknown[]
) => Effect.Effect<unknown, unknown, InstanceType<typeof Caller>>;
/** Calls a handler as the renderer with `webContents.id` 1. */
const asCaller = (method: string, args: unknown[]) =>
  (handlers as unknown as Record<string, AnyHandler>)[method]!(...args).pipe(
    Effect.provideService(Caller, { webContents: { id: 1 } as unknown as WebContents }),
  );
const call = (method: string, ...args: unknown[]) => runtime.runPromise(asCaller(method, args));
const callExit = (method: string, ...args: unknown[]) =>
  runtime.runPromiseExit(asCaller(method, args));

const platform = process.platform;
const setPlatform = (value: string) => Object.defineProperty(process, "platform", { value });

beforeEach(() => {
  vi.clearAllMocks();
  services.repo = fakeRepo({ kind: "local", path: "/work/repo" });
  services.getRepo = null;
  services.hosts.clear();
  services.connected.length = 0;
  services.hidden.clear();
  services.owners.length = 0;
  terminals.missing.clear();
  terminals.denied.clear();
  terminals.failing.clear();
  vi.stubEnv("TERMINAL", "");
});
afterEach(() => {
  setPlatform(platform);
  vi.unstubAllEnvs();
});
afterAll(() => runtime.dispose());

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

describe("app and dialog handlers", () => {
  it("loads and saves the app state", async () => {
    state.loadState.mockReturnValue({ tabs: ["local:/a"], activeTab: null, recent: [] });
    expect(await call("app.getState")).toEqual({ tabs: ["local:/a"], activeTab: null, recent: [] });
    const next = { tabs: [], activeTab: null, recent: ["local:/a"] };
    await call("app.setState", next);
    expect(state.saveState).toHaveBeenCalledWith(next);
  });

  it("reads and changes the settings", async () => {
    expect(await call("settings.get")).toEqual({ terminal: "" });
    expect(await call("settings.set", { theme: "dark", codeFontSize: 14 })).toEqual({
      terminal: "",
      theme: "dark",
      codeFontSize: 14,
    });
    expect(state.updateSettings).toHaveBeenCalledWith({ theme: "dark", codeFontSize: 14 });
  });

  it("reports the version and platform", async () => {
    expect(await call("app.version")).toEqual({ version: "1.2.3", platform: process.platform });
  });

  it("picks a directory, attached to the caller's window if any", async () => {
    expect(await call("dialog.pickDirectory")).toBe("/picked");
    expect(electron.dialog.showOpenDialog).toHaveBeenLastCalledWith({
      properties: ["openDirectory", "createDirectory"],
    });
    const win = { id: 1 };
    electron.BrowserWindow.fromWebContents.mockReturnValueOnce(win);
    await call("dialog.pickDirectory");
    expect(electron.BrowserWindow.fromWebContents).toHaveBeenLastCalledWith({ id: 1 });
    expect(electron.dialog.showOpenDialog).toHaveBeenLastCalledWith(win, expect.any(Object));

    electron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
    expect(await call("dialog.pickDirectory")).toBeNull();
    electron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [] });
    expect(await call("dialog.pickDirectory")).toBeNull();
  });
});

describe("shell handlers", () => {
  it("opens http(s) links only", async () => {
    await call("shell.openExternal", "https://example.org/x");
    await call("shell.openExternal", "HTTP://example.org/y");
    expect(electron.shell.openExternal).toHaveBeenCalledWith("https://example.org/x");
    expect(electron.shell.openExternal).toHaveBeenCalledWith("HTTP://example.org/y");
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "not a url"]) {
      const exit = await callExit("shell.openExternal", url);
      expect(exit).toEqual(
        Exit.fail(new InvalidInputError({ message: `Refusing to open ${url}` })),
      );
    }
    expect(electron.shell.openExternal).toHaveBeenCalledTimes(2);
  });

  it("reports links that cannot be opened", async () => {
    electron.shell.openExternal.mockRejectedValueOnce(new Error("no handler"));
    expect(await callExit("shell.openExternal", "https://x.org")).toEqual(
      Exit.fail(new InvalidInputError({ message: "Cannot open https://x.org: no handler" })),
    );
  });

  it("asks only plausible web origins whether they run GitLab", async () => {
    avatars.isGitlab.mockImplementation((origin: string) =>
      Effect.succeed(origin !== "https://git.other.io"),
    );
    expect(await call("web.isGitlab", "https://git.corp.io")).toBe(true);
    // With its own scheme and port.
    expect(await call("web.isGitlab", "http://code.corp.io:8443")).toBe(true);
    expect(await call("web.isGitlab", "https://git.other.io")).toBe(false);
    // Not asked: GitHub, ssh aliases, and anything that is not a bare http(s) origin.
    for (const origin of [
      "https://github.com",
      "https://fedora",
      "git.corp.io",
      "https://git.corp.io/path",
      "ftp://git.corp.io",
      "https://user@git.corp.io",
    ])
      expect(await call("web.isGitlab", origin)).toBe(false);
    expect(avatars.isGitlab.mock.calls).toEqual([
      ["https://git.corp.io"],
      ["http://code.corp.io:8443"],
      ["https://git.other.io"],
    ]);
  });

  it("reveals local files and folders", async () => {
    await call("shell.revealInFinder", "local:/work/repo", "src/a b.ts");
    expect(electron.shell.showItemInFolder).toHaveBeenCalledWith(
      resolve("/work/repo", "src/a b.ts"),
    );
    await call("shell.revealInFinder", "local:/work/repo");
    expect(electron.shell.openPath).toHaveBeenCalledWith("/work/repo");
  });

  it("reveals nothing outside the repository and reports failures", async () => {
    for (const path of ["../etc/passwd", "a/../../x", "/etc/passwd", "."]) {
      const exit = await callExit("shell.revealInFinder", "local:/work/repo", path);
      expect(JSON.stringify(exit)).toContain("is outside the repository");
    }
    expect(electron.shell.showItemInFolder).not.toHaveBeenCalled();
    electron.shell.openPath.mockResolvedValueOnce("Failed to open");
    expect(await callExit("shell.revealInFinder", "local:/work/repo")).toEqual(
      Exit.fail(new InvalidInputError({ message: "Failed to open" })),
    );
  });

  it("does not reveal remote files", async () => {
    services.repo = fakeRepo({ kind: "ssh", host: "fedora", path: "/srv/repo" });
    await call("shell.revealInFinder", "ssh://fedora/srv/repo", "a");
    await call("shell.revealInFinder", "ssh://fedora/srv/repo");
    expect(electron.shell.showItemInFolder).not.toHaveBeenCalled();
    expect(electron.shell.openPath).not.toHaveBeenCalled();
  });

  const local = () => fakeRepo({ kind: "local", path: "/work/it's" });
  const remote = () => fakeRepo({ kind: "ssh", host: "fedora", path: "/srv/my repo" });
  const detached = { detached: true, stdio: "ignore" };
  const waited = { stdio: ["ignore", "ignore", "pipe"] };

  it("opens Terminal.app on macOS", async () => {
    setPlatform("darwin");
    services.repo = local();
    await call("shell.openTerminal", services.repo.id);
    expect(terminals.spawn).toHaveBeenLastCalledWith(
      "osascript",
      [
        "-e",
        `tell application id "com.apple.Terminal"\n  activate\n  do script "cd '/work/it'\\\\''s'"\nend tell`,
      ],
      waited,
    );
    services.repo = remote();
    await call("shell.openTerminal", services.repo.id);
    const script = (terminals.spawn.mock.lastCall![1] as string[])[1]!;
    expect(script).toContain(
      `do script "ssh -t -- fedora 'cd '\\\\''/srv/my repo'\\\\'' && exec $SHELL -l'"`,
    );
  });

  it("reports what a scripted terminal answered", async () => {
    setPlatform("darwin");
    terminals.failing.set(
      "osascript",
      "execution error: Not authorized to send Apple events (-1743)",
    );
    expect(await callExit("shell.openTerminal", services.repo.id)).toEqual(
      Exit.fail(
        new InvalidInputError({
          message:
            "Could not open Terminal: execution error: Not authorized to send Apple events (-1743)",
        }),
      ),
    );
  });

  it("opens cmd on Windows", async () => {
    setPlatform("win32");
    services.repo = local();
    await call("shell.openTerminal", services.repo.id);
    expect(terminals.spawn).toHaveBeenLastCalledWith("cmd.exe", [`/d /s /c "start "" "cmd.exe""`], {
      cwd: "/work/it's",
      windowsVerbatimArguments: true,
      ...detached,
    });
    services.repo = remote();
    await call("shell.openTerminal", services.repo.id);
    expect(terminals.spawn).toHaveBeenLastCalledWith(
      "cmd.exe",
      [`/d /s /c "start "" "ssh" "-t" "--" "fedora" "cd '/srv/my repo' && exec $SHELL -l""`],
      { windowsVerbatimArguments: true, ...detached },
    );
    // cmd.exe expands `%VAR%` even in quotes.
    services.repo = fakeRepo({ kind: "ssh", host: "fedora", path: "/srv/100%" });
    const exit = await callExit("shell.openTerminal", services.repo.id);
    expect(JSON.stringify(exit)).toContain("Cannot pass");
    expect(terminals.spawn).toHaveBeenCalledTimes(2);
  });

  it("opens the first available terminal emulator elsewhere", async () => {
    setPlatform("linux");
    services.repo = local();
    await call("shell.openTerminal", services.repo.id);
    expect(terminals.spawn).toHaveBeenLastCalledWith("x-terminal-emulator", [], {
      cwd: "/work/it's",
      ...detached,
    });
    services.repo = remote();
    terminals.missing.add("x-terminal-emulator");
    await call("shell.openTerminal", services.repo.id);
    expect(terminals.spawn).toHaveBeenLastCalledWith(
      "gnome-terminal",
      ["--", "ssh", "-t", "--", "fedora", "cd '/srv/my repo' && exec $SHELL -l"],
      detached,
    );
    vi.stubEnv("TERMINAL", "my-term");
    await call("shell.openTerminal", services.repo.id);
    expect(terminals.spawn).toHaveBeenLastCalledWith(
      "my-term",
      ["-e", "ssh", "-t", "--", "fedora", "cd '/srv/my repo' && exec $SHELL -l"],
      detached,
    );
  });

  it("opens the terminal chosen in the settings", async () => {
    try {
      // A program the user picked: it opens local repositories, Terminal opens remote ones.
      state.loadSettings.mockReturnValue({ terminal: "/Applications/Some Term.app" });
      setPlatform("darwin");
      services.repo = local();
      await call("shell.openTerminal", services.repo.id);
      expect(terminals.spawn).toHaveBeenLastCalledWith(
        "open",
        ["-a", "/Applications/Some Term.app", "/work/it's"],
        waited,
      );
      services.repo = remote();
      await call("shell.openTerminal", services.repo.id);
      expect(terminals.spawn.mock.lastCall![0]).toBe("osascript");
      // A known one runs ssh itself.
      state.loadSettings.mockReturnValue({ terminal: "ghostty" });
      setPlatform("linux");
      await call("shell.openTerminal", services.repo.id);
      expect(terminals.spawn).toHaveBeenLastCalledWith(
        "ghostty",
        ["-e", "ssh", "-t", "--", "fedora", "cd '/srv/my repo' && exec $SHELL -l"],
        detached,
      );
      terminals.missing.add("ghostty");
      expect(await callExit("shell.openTerminal", services.repo.id)).toEqual(
        Exit.fail(
          new InvalidInputError({ message: "Could not open Ghostty: spawn ghostty ENOENT" }),
        ),
      );
    } finally {
      state.loadSettings.mockReturnValue({ terminal: "" });
      setPlatform("darwin");
    }
  });

  it("lists the terminals to choose from", async () => {
    setPlatform("linux");
    const { defaultName, terminals: list } = (await call("settings.terminals")) as {
      defaultName: string;
      terminals: unknown[];
    };
    expect(defaultName).toBe("$TERMINAL or the system's");
    expect(list).toContainEqual({ id: "ptyxis", name: "Ptyxis", installed: expect.any(Boolean) });
  });

  it("makes a terminal chosen in a file dialog the setting", async () => {
    setPlatform("darwin");
    const dir = mkdtempSync(join(tmpdir(), "gitdove-term-"));
    try {
      const app = join(dir, "Some Term.app");
      mkdirSync(app);
      electron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [app] });
      expect(await call("settings.pickTerminal")).toEqual({ terminal: app });
      expect(state.updateSettings).toHaveBeenLastCalledWith({ terminal: app });
      expect(electron.dialog.showOpenDialog.mock.lastCall![0]).toMatchObject({
        filters: [{ name: "Applications", extensions: ["app"] }],
      });

      electron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [] });
      expect(await call("settings.pickTerminal")).toBeNull();
      electron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [dir] });
      expect(await callExit("settings.pickTerminal")).toEqual(
        Exit.fail(new InvalidInputError({ message: `${basename(dir)} is not an application` })),
      );
      expect(state.updateSettings).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails, instead of crashing, without a terminal emulator", async () => {
    setPlatform("linux");
    for (const t of [
      "x-terminal-emulator",
      "gnome-terminal",
      "ptyxis",
      "konsole",
      "xfce4-terminal",
      "xterm",
    ])
      terminals.missing.add(t);
    const exit = await callExit("shell.openTerminal", services.repo.id);
    expect(exit).toEqual(
      Exit.fail(
        new InvalidInputError({
          message: "No terminal emulator found. Choose the one to use in Settings.",
        }),
      ),
    );
    // One that is there but would not start is no missing terminal.
    terminals.missing.delete("gnome-terminal");
    terminals.denied.add("gnome-terminal");
    expect(await callExit("shell.openTerminal", services.repo.id)).toEqual(
      Exit.fail(
        new InvalidInputError({
          message: "Could not open a terminal: spawn gnome-terminal EACCES",
        }),
      ),
    );
    setPlatform("darwin");
    terminals.missing.add("osascript");
    expect(JSON.stringify(await callExit("shell.openTerminal", services.repo.id))).toContain(
      "Could not open Terminal: spawn osascript ENOENT",
    );
  });
});

describe.skipIf(process.platform === "win32")("ssh handlers", () => {
  let dir = "";
  const home = process.env.HOME;
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "gitdove-ipc-")));
    const browse = join(dir, "browse");
    for (const d of [
      "zeta",
      "Alpha",
      "repo/.git/objects",
      "bare.git/objects",
      ".hidden",
      "..dots",
      "new\nline",
      "linked",
    ]) {
      mkdirSync(join(browse, d), { recursive: true });
    }
    writeFileSync(join(browse, "bare.git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(browse, "repo", ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(browse, "linked", ".git"), "gitdir: /elsewhere\n");
    writeFileSync(join(browse, "file.txt"), "");
    mkdirSync(join(dir, "home", "projects"), { recursive: true });
  });
  afterAll(() => {
    process.env.HOME = home;
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists configured hosts", async () => {
    expect(await call("ssh.hosts")).toEqual(["fedora", "box"]);
  });

  it("lists sub-directories and marks repositories", async () => {
    const r = await call("ssh.listDir", "fedora", join(dir, "browse"));
    expect(services.connected).toEqual(["fedora"]);
    // Listing only reads, so it may be retried after a dropped connection.
    expect((services.hosts.get("fedora") as ReturnType<typeof shellHost>).shOptions).toEqual([
      { idempotent: true },
    ]);
    expect(r).toEqual({
      path: join(dir, "browse"),
      entries: [
        { name: "..dots", isDir: true, isRepo: false },
        { name: ".hidden", isDir: true, isRepo: false },
        { name: "Alpha", isDir: true, isRepo: false },
        { name: "bare.git", isDir: true, isRepo: true },
        { name: "linked", isDir: true, isRepo: true },
        { name: "new\nline", isDir: true, isRepo: false },
        { name: "repo", isDir: true, isRepo: true },
        { name: "zeta", isDir: true, isRepo: false },
      ],
    });
  });

  it("starts in the home directory", async () => {
    process.env.HOME = join(dir, "home");
    expect(await call("ssh.listDir", "fedora", "")).toEqual({
      path: join(dir, "home"),
      entries: [{ name: "projects", isDir: true, isRepo: false }],
    });
  });

  it("expands ~ to the home directory and hides .git", async () => {
    process.env.HOME = join(dir, "browse");
    expect(await call("ssh.listDir", "fedora", "~/repo")).toEqual({
      path: join(dir, "browse", "repo"),
      entries: [],
    });
    expect((await call("ssh.listDir", "fedora", "~")) as { path: string }).toMatchObject({
      path: join(dir, "browse"),
    });
  });

  it("fails for a missing directory", async () => {
    const exit = await callExit("ssh.listDir", "fedora", join(dir, "nope"));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(JSON.stringify(exit)).toContain("CommandError");
  });
});

describe("repository lifecycle handlers", () => {
  it("opens and closes repositories", async () => {
    expect(await call("repo.open", { kind: "local", path: "/a" })).toEqual({
      method: "info",
      args: [],
    });
    await call("repo.close", "local:/a");
    expect(services.connected).toEqual(["close local:/a by 1"]);
    expect(services.owners).toEqual([1]);
  });

  it("shows and hides repositories without opening them", async () => {
    services.getRepo = () => Effect.die("must not open");
    await call("repo.setVisible", "local:/a", false);
    await call("repo.setVisible", "local:/a", true);
    expect(services.connected).toEqual(["hide local:/a by 1", "show local:/a by 1"]);
    expect(services.owners).toEqual([]);
  });

  it("initializes a repository on its host, then opens it", async () => {
    expect(await call("repo.init", { kind: "ssh", host: "fedora", path: "/srv/new" })).toEqual({
      method: "info",
      args: [],
    });
    await call("repo.init", { kind: "local", path: "/tmp/new" });
    expect((services.hosts.get("fedora") as ReturnType<typeof shellHost>).execs).toEqual([
      ["git", ["init", "--", "/srv/new"]],
    ]);
    expect((services.hosts.get(LOCAL_HOST) as ReturnType<typeof shellHost>).execs).toEqual([
      ["git", ["init", "--", "/tmp/new"]],
    ]);
  });

  it("clones on the target host and refuses option-like URLs", async () => {
    const safe = ["-c", "protocol.ext.allow=never", "-c", "protocol.fd.allow=never"];
    await call("repo.clone", "git@github.com:a/b.git", {
      kind: "ssh",
      host: "fedora",
      path: "/srv/b",
    });
    await call("repo.clone", "https://x/c.git", { kind: "local", path: "/tmp/c" });
    expect((services.hosts.get("fedora") as ReturnType<typeof shellHost>).execs).toEqual([
      [
        "git",
        [...safe, "clone", "--no-recurse-submodules", "--", "git@github.com:a/b.git", "/srv/b"],
      ],
    ]);
    expect((services.hosts.get(LOCAL_HOST) as ReturnType<typeof shellHost>).execs).toEqual([
      ["git", [...safe, "clone", "--no-recurse-submodules", "--", "https://x/c.git", "/tmp/c"]],
    ]);
    for (const url of ["--upload-pack=evil", "ext::sh -c touch% /tmp/pwned", "FD::17", ""]) {
      const exit = await callExit("repo.clone", url, { kind: "local", path: "/tmp/d" });
      expect(exit).toEqual(Exit.fail(new InvalidInputError({ message: "Invalid URL" })));
    }
    expect(services.hosts.get(LOCAL_HOST)).toBeDefined();
    expect((services.hosts.get(LOCAL_HOST) as ReturnType<typeof shellHost>).execs).toHaveLength(1);
  });
});

describe("repository handlers", () => {
  const special = new Set([
    "repo.open",
    "repo.close",
    "repo.init",
    "repo.clone",
    "repo.hiddenRefs",
    "repo.setHiddenRefs",
    "repo.setVisible",
  ]);
  const delegating = Object.keys(handlers).filter((m) => m.startsWith("repo.") && !special.has(m));

  it.each(delegating)("%s calls the repository method with its arguments", async (method) => {
    const ids: string[] = [];
    services.getRepo = (id) => {
      ids.push(id);
      return Effect.succeed(services.repo);
    };
    const arity = (handlers as unknown as Record<string, AnyHandler>)[method]!.length;
    const args = ["a1", "a2", "a3", "a4"].slice(0, arity - 1);
    expect(await call(method, "local:/work/repo", ...args)).toEqual({
      method: method.slice("repo.".length),
      args,
    });
    expect(ids).toEqual(["local:/work/repo"]);
  });

  it("reads and stores hidden refs", async () => {
    services.hidden.set("local:/work/repo", ["refs/heads/x"]);
    expect(await call("repo.hiddenRefs", "local:/work/repo")).toEqual(["refs/heads/x"]);
    await call("repo.setHiddenRefs", "local:/work/repo", ["refs/heads/y", "refs/tags/t"]);
    expect(services.hidden.get("local:/work/repo")).toEqual(["refs/heads/y", "refs/tags/t"]);
    expect(services.repo.setHiddenRefs).toHaveBeenCalledWith(["refs/heads/y", "refs/tags/t"]);
  });
});

describe("updater handlers", () => {
  it("delegates to the updater", async () => {
    expect(await call("updater.status")).toEqual({ kind: "idle" });
    await call("updater.check");
    await call("updater.install");
    expect(updater.check).toHaveBeenCalledTimes(1);
    expect(updater.install).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// IPC entry point
// ---------------------------------------------------------------------------

describe("registerIpc", () => {
  type Invoke = (event: unknown, method: unknown, args: unknown) => Promise<RpcResult<unknown>>;
  const sender = { id: 1, once: vi.fn() };
  const invoke = (method: unknown, args: unknown) => {
    registerIpc(runtime);
    expect(electron.ipcMain.handle).toHaveBeenCalledWith(IPC_INVOKE, expect.any(Function));
    const handler = electron.ipcMain.handle.mock.lastCall![1] as Invoke;
    return handler({ sender }, method, args);
  };

  it("rejects unknown methods", async () => {
    for (const method of ["no.such", "toString", "__proto__", 42]) {
      expect(await invoke(method, [])).toEqual({
        ok: false,
        error: { tag: "BadRequest", message: `Unknown method ${String(method)}` },
      });
    }
  });

  it("rejects malformed arguments before they reach a handler", async () => {
    const id = "local:/work/repo";
    const bad: [string, unknown][] = [
      ["app.version", "not-an-array"],
      ["app.version", [1]],
      ["settings.set", [{ theme: "blue" }]],
      ["settings.set", [{ syntaxThemeLight: "vitesse-dark" }]],
      ["settings.set", [{ codeFontSize: 100 }]],
      ["settings.set", [{ zoom: 3 }]],
      ["settings.set", [{ codeFont: "a\nb" }]],
      // A program to run comes from the file dialog only.
      ["settings.set", [{ terminal: "/bin/sh" }]],
      ["settings.set", [null]],
      ["repo.status", []],
      ["repo.status", [42]],
      ["repo.status", ["nope"]],
      ["repo.status", ["local:"]],
      ["repo.status", ["ssh://-oProxyCommand=x/srv"]],
      ["repo.stage", [id, "a"]],
      ["repo.stage", [id, ["a", 1]]],
      ["repo.setHiddenRefs", [id, ["refs/heads/y", 42, null]]],
      ["repo.stashPop", [id, -1]],
      ["repo.stashPop", [id, 1.5]],
      ["repo.reset", [id, "HEAD", "keep"]],
      ["repo.push", [id, { force: "yes", setUpstream: false }]],
      ["repo.open", [{ kind: "ssh", host: "-oProxyCommand=x", path: "/srv" }]],
      ["repo.open", [{ kind: "ssh", host: "box", path: "" }]],
      ["repo.open", [{ kind: "nfs", path: "/srv" }]],
      // The local host is not an SSH host, whatever its id.
      ["repo.open", [{ kind: "ssh", host: LOCAL_HOST, path: "/srv" }]],
      ["ssh.listDir", [LOCAL_HOST, null]],
      ["repo.status", [`ssh://${LOCAL_HOST}/srv`]],
      ["ssh.listDir", ["fedora --", null]],
      ["app.setState", [{ tabs: "x", activeTab: null, recent: [] }]],
      ["repo.graphRows", [id, 1, 0, 4097]],
      ["repo.cherryPick", [id, []]],
      ["repo.cherryPick", [id, Array.from({ length: 4097 }, () => "a")]],
      ["repo.revert", [id, ["a", 1]]],
      ["repo.findCommits", [id, 1, []]],
      ["repo.stashBranch", [id, "b", 0, 42]],
      ["repo.setVisible", [id, "yes"]],
    ];
    services.getRepo = () => Effect.die("must not be called");
    for (const [method, args] of bad) {
      const r = await invoke(method, args);
      expect(r, `${method} ${JSON.stringify(args)}`).toMatchObject({
        ok: false,
        error: { tag: "BadRequest" },
      });
      expect(!r.ok && r.error.message).toMatch(`Invalid arguments for ${method}: `);
    }
    expect(log.error).not.toHaveBeenCalled();
  });

  it("accepts well-formed arguments", async () => {
    expect(await invoke("repo.graphRows", ["local:/work/repo", 1, 4096, 8192])).toMatchObject({
      ok: true,
    });
    expect(
      await invoke("repo.merge", ["ssh://fedora/srv/a", "main", { ffOnly: true }]),
    ).toMatchObject({ ok: true });
    expect(await invoke("shell.revealInFinder", ["local:/work/repo"])).toMatchObject({ ok: true });
    // Unknown properties are dropped.
    await invoke("app.setState", [{ tabs: [], activeTab: null, recent: [], extra: 1 }]);
    expect(state.saveState).toHaveBeenLastCalledWith({ tabs: [], activeTab: null, recent: [] });
  });

  it("runs edit commands in the window that asked", async () => {
    registerIpc(runtime);
    const handler = electron.ipcMain.handle.mock.lastCall![1] as Invoke;
    const editor = { id: 2, once: vi.fn(), paste: vi.fn() };
    expect(await handler({ sender: editor }, "app.edit", ["paste"])).toEqual({ ok: true });
    expect(editor.paste).toHaveBeenCalledOnce();
    expect(await handler({ sender: editor }, "app.edit", ["destroy"])).toMatchObject({
      ok: false,
      error: { tag: "BadRequest" },
    });
  });

  it("returns values", async () => {
    expect(await invoke("app.version", [])).toEqual({
      ok: true,
      value: { version: "1.2.3", platform: process.platform },
    });
  });

  it("serializes typed failures with their stderr", async () => {
    services.getRepo = () =>
      Effect.fail(
        new CommandError({
          message: "bad revision",
          command: "git log",
          exitCode: 128,
          stderr: "fatal: bad revision",
        }),
      ) as never;
    expect(await invoke("repo.status", ["local:/x"])).toEqual({
      ok: false,
      error: { tag: "CommandError", message: "bad revision", detail: "fatal: bad revision" },
    });
    expect(log.warn).toHaveBeenCalledWith("repo.status failed: bad revision");
    services.getRepo = () =>
      Effect.fail(
        new NotARepositoryError({
          message: "/x cannot be opened",
          path: "/x",
          stderr: "fatal: detected dubious ownership",
        }),
      ) as never;
    expect(await invoke("repo.status", ["local:/x"])).toEqual({
      ok: false,
      error: {
        tag: "NotARepositoryError",
        message: "/x cannot be opened",
        detail: "fatal: detected dubious ownership",
      },
    });
    expect(await invoke("shell.openExternal", ["ftp://x"])).toEqual({
      ok: false,
      error: { tag: "InvalidInputError", message: "Refusing to open ftp://x" },
    });
  });

  it("caps error details and logs expected failures quietly", async () => {
    services.getRepo = () =>
      Effect.fail(
        new CommandError({ message: "x", command: "c", exitCode: 1, stderr: "e".repeat(100_000) }),
      ) as never;
    const r = await invoke("repo.status", ["local:/x"]);
    expect(!r.ok && r.error.detail!.length).toBeLessThan(17_000);
    services.getRepo = () => Effect.fail(new StaleGraphError({ message: "outdated" })) as never;
    log.warn.mockClear();
    await invoke("repo.status", ["local:/x"]);
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith("repo.status: outdated");
    // A late request for a closed repository, too.
    services.getRepo = () =>
      Effect.fail(new RepoNotOpenError({ message: "closed", repo: "local:/x" })) as never;
    await invoke("repo.status", ["local:/x"]);
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith("repo.status: closed");
  });

  it("reports interruptions and defects", async () => {
    services.getRepo = () => Effect.interrupt;
    expect(await invoke("repo.status", ["local:/x"])).toEqual({
      ok: false,
      error: { tag: "Interrupted", message: "Operation was cancelled" },
    });
    services.getRepo = () => Effect.die(new Error("boom"));
    const r = await invoke("repo.status", ["local:/x"]);
    expect(r).toMatchObject({ ok: false, error: { tag: "Defect" } });
    expect(!r.ok && r.error.message).toContain("boom");
    expect(log.error).toHaveBeenCalledWith("Unexpected error", expect.stringContaining("boom"));
  });

  it("releases the repositories of a renderer when it goes away", async () => {
    const renderer = { id: 5, once: vi.fn() };
    registerIpc(runtime);
    const handler = electron.ipcMain.handle.mock.lastCall![1] as Invoke;
    await handler({ sender: renderer }, "repo.status", ["local:/work/repo"]);
    await handler({ sender: renderer }, "repo.refs", ["local:/work/repo"]);
    expect(services.owners).toEqual([5, 5]);
    expect(renderer.once).toHaveBeenCalledTimes(1);
    expect(renderer.once).toHaveBeenCalledWith("destroyed", expect.any(Function));
    renderer.once.mock.calls[0]![1]();
    await vi.waitFor(() => expect(services.connected).toEqual(["release 5"]));
  });

  it("releases the repositories of a renderer whose process crashed", async () => {
    const renderer = { id: 7, once: vi.fn() };
    const { releaseRenderer } = registerIpc(runtime);
    await releaseRenderer(renderer as unknown as WebContents);
    expect(services.connected).toEqual(["release 7"]);
  });

  describe.skipIf(process.platform === "win32")("cancellation", () => {
    type Cancel = (event: unknown, id: unknown) => void;
    const setup = () => {
      registerIpc(runtime);
      const handler = electron.ipcMain.handle.mock.lastCall![1] as (
        event: unknown,
        method: unknown,
        args: unknown,
        id?: unknown,
      ) => Promise<RpcResult<unknown>>;
      const [channel, cancel] = electron.ipcMain.on.mock.lastCall as [string, Cancel];
      expect(channel).toBe(IPC_CANCEL);
      return { handler, cancel };
    };
    let dir = "";
    beforeAll(() => {
      dir = realpathSync(mkdtempSync(join(tmpdir(), "gitdove-cancel-")));
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    /** A repository whose `status` runs a command that takes long; returns its pid file. */
    const slowStatus = (name: string) => {
      const pidFile = join(dir, name);
      services.repo = Object.assign(fakeRepo({ kind: "local", path: "/work/repo" }), {
        status: () => spawn("/bin/sh", ["-c", `echo $$ > '${pidFile}'; exec sleep 30`]),
        commit: () => Effect.sleep("300 millis").pipe(Effect.as("committed")),
      });
      return async () => {
        await vi.waitFor(() => expect(readFileSync(pidFile, "utf8")).toMatch(/^\d+\n$/));
        return Number(readFileSync(pidFile, "utf8"));
      };
    };
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    it("interrupts a read and kills its command", async () => {
      const { handler, cancel } = setup();
      const pid = slowStatus("status");
      const result = handler({ sender }, "repo.status", ["local:/work/repo"], 7);
      const running = await pid();
      expect(alive(running)).toBe(true);
      // Another renderer's request with the same id is someone else's.
      cancel({ sender: { id: 2 } }, 7);
      cancel({ sender }, 8);
      await new Promise((r) => setTimeout(r, 100));
      expect(alive(running)).toBe(true);

      cancel({ sender }, 7);
      expect(await result).toEqual({
        ok: false,
        error: { tag: "Interrupted", message: "Operation was cancelled" },
      });
      await vi.waitFor(() => expect(alive(running)).toBe(false));
      expect(log.warn).not.toHaveBeenCalled();
    });

    it("never interrupts writes, nor requests without an id", async () => {
      const { handler, cancel } = setup();
      const pid = slowStatus("plain");
      const write = handler(
        { sender },
        "repo.commit",
        ["local:/work/repo", "m", { amend: false }],
        9,
      );
      cancel({ sender }, 9);
      expect(await write).toEqual({ ok: true, value: "committed" });

      const read = handler({ sender }, "repo.status", ["local:/work/repo"]);
      const running = await pid();
      cancel({ sender }, undefined);
      await new Promise((r) => setTimeout(r, 100));
      expect(alive(running)).toBe(true);
      process.kill(running);
      expect(await read).toMatchObject({ ok: false });
    });

    it("interrupts the requests of a renderer that goes away", async () => {
      const renderer = { id: 6, once: vi.fn() };
      const { handler } = setup();
      const pid = slowStatus("gone");
      const result = handler({ sender: renderer }, "repo.status", ["local:/work/repo"], 1);
      const running = await pid();
      renderer.once.mock.calls[0]![1]();
      expect(await result).toMatchObject({ ok: false, error: { tag: "Interrupted" } });
      await vi.waitFor(() => expect(alive(running)).toBe(false));
    });
  });

  it("logs slow calls", async () => {
    vi.spyOn(performance, "now").mockReturnValueOnce(1000).mockReturnValueOnce(1750);
    await invoke("app.version", []);
    expect(log.info).toHaveBeenCalledWith("app.version took 750ms");
    vi.restoreAllMocks();
  });
});
