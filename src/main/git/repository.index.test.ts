/** Staging, discarding, stashing, diffs and comparisons. See `repository.fixture.ts` for the setup. */
import { describe, expect, it } from "vitest";
import { added, noShell, targets, useRepoFixture } from "./repository.fixture";

describe.skipIf(noShell).each(targets)("Repository index and diffs on %s", (hostId) => {
  const t = useRepoFixture(hostId);
  const { run, fails, sh, head, open } = t;

  it("applies stash entries by index", async () => {
    await sh("echo one > f.txt");
    await run(t.repo.stash("first", false));
    await sh("echo two > f.txt && echo u > u.txt");
    await run(t.repo.stash(null, true));
    let stashes = (await run(t.repo.refs())).stashes;
    expect(stashes.map((s) => s.index)).toEqual([0, 1]);
    expect(stashes[1]!.message).toContain("first");
    await run(t.repo.stashApply(1));
    expect(await sh("cat f.txt")).toBe("one");
    await run(t.repo.discard(["f.txt"], []));
    await run(t.repo.stashDrop(1));
    stashes = (await run(t.repo.refs())).stashes;
    expect(stashes).toHaveLength(1);
    await run(t.repo.stashPop(0));
    expect(await sh("cat f.txt u.txt")).toBe("two\nu");
    expect((await run(t.repo.refs())).stashes).toEqual([]);
    expect((await fails(t.repo.stashPop(0)))._tag).toBe("CommandError");
  });

  it("acts on stashes by hash even after the list changed", async () => {
    await sh("echo one > f.txt");
    await run(t.repo.stash("first", false));
    const [first] = (await run(t.repo.refs())).stashes;
    // Another tool pushes a stash: "first" is now stash@{1}.
    await sh("echo two > f.txt && git stash -q");
    await run(t.repo.stashApply(0, first!.hash));
    expect(await sh("cat f.txt")).toBe("one");
    await run(t.repo.discard(["f.txt"], []));
    await run(t.repo.stashDrop(0, first!.hash));
    const left = (await run(t.repo.refs())).stashes;
    expect(left.map((s) => s.message)).not.toContainEqual(expect.stringContaining("first"));
    expect(left).toHaveLength(1);
    // A stash that is gone is not mistaken for another, nor is a commit that is no stash.
    expect((await fails(t.repo.stashPop(0, first!.hash)))._tag).toBe("InvalidInputError");
    expect((await fails(t.repo.stashDrop(0, await t.head())))._tag).toBe("InvalidInputError");
    expect((await fails(t.repo.stashBranch("x", 0, first!.hash)))._tag).toBe("InvalidInputError");
    expect(await run(t.repo.refs())).toMatchObject({ stashes: left });
    expect(await sh("git branch --list x")).toBe("");

    // A branch from a stash starts at the commit the stash was made on.
    await sh("git commit -q --allow-empty -m three");
    await run(t.repo.stashBranch("from-stash", 0, left[0]!.hash));
    expect(await sh("git rev-parse --abbrev-ref HEAD")).toBe("from-stash");
    expect(await sh("git log -1 --format=%s")).toBe("two");
    expect(await sh("cat f.txt")).toBe("two");
    expect((await run(t.repo.refs())).stashes).toEqual([]);
  });

  it("renames a stash in place, on the branch it was made on", async () => {
    for (const n of ["a", "b", "c"]) {
      await sh(`echo ${n} > f.txt`);
      await run(t.repo.stash(n === "b" ? null : `stash ${n}`, false));
    }
    const subjects = () => sh("git stash list --format=%gs");
    const before = (await run(t.repo.refs())).stashes;
    expect(await subjects()).toMatch(/^On main: stash c\nWIP on main: \w+ .*\nOn main: stash a$/);

    await run(t.repo.stashRename(" renamed b ", 1));
    await run(t.repo.stashRename("renamed a", 2, before[2]!.hash));
    expect(await subjects()).toBe("On main: stash c\nOn main: renamed b\nOn main: renamed a");
    const after = (await run(t.repo.refs())).stashes;
    expect(after.map((s) => [s.hash, s.time])).toEqual(before.map((s) => [s.hash, s.time]));

    // By hash, wherever another tool moved it; a gone stash is not mistaken for another.
    await sh("echo d > f.txt && git stash -q");
    await run(t.repo.stashRename("first", 0, before[0]!.hash));
    expect(await subjects()).toMatch(/^WIP on main: .*\nOn main: first\nOn main: renamed b\n/);
    await run(t.repo.stashDrop(1, before[0]!.hash));
    expect((await fails(t.repo.stashRename("x", 1, before[0]!.hash)))._tag).toBe(
      "InvalidInputError",
    );
    expect((await fails(t.repo.stashRename("x", 9)))._tag).toBe("InvalidInputError");
    expect((await fails(t.repo.stashRename(" ", 0)))._tag).toBe("InvalidInputError");
    expect((await fails(t.repo.stashRename("a\nb", 0)))._tag).toBe("InvalidInputError");
    expect(await subjects()).toMatch(/^WIP on main: .*\nOn main: renamed b\nOn main: renamed a$/);

    // The renamed stash is still a stash, with its changes.
    await run(t.repo.stashPop(2));
    expect(await sh("cat f.txt")).toBe("a");
  });

  it("renames the only stash", async () => {
    await sh("echo a > f.txt");
    await run(t.repo.stash("only", false));
    await run(t.repo.stashRename("renamed", 0));
    expect(await sh("git stash list --format=%gs")).toBe("On main: renamed");
    expect((await run(t.repo.refs())).stashes.map((s) => s.message)).toEqual(["On main: renamed"]);
  });

  it("refuses to rename a stash next to an entry for the same commit", async () => {
    await sh("echo a > f.txt");
    await run(t.repo.stash("a", false));
    await sh("echo b > f.txt");
    await run(t.repo.stash("b", false));
    // [a again, b, a]: renaming the older "a" stores the three back, none next to its twin.
    await sh("git stash store -m again $(git rev-parse 'stash@{1}')");
    await run(t.repo.stashRename("older", 2));
    expect(await sh("git stash list --format=%gs")).toBe("again\nOn main: b\nOn main: older");
    // [again, older]: git would add no entry when storing either back.
    await run(t.repo.stashDrop(1));
    for (const index of [0, 1]) {
      expect((await fails(t.repo.stashRename("x", index)))._tag).toBe("InvalidInputError");
    }
    expect(await sh("git stash list --format=%gs")).toBe("again\nOn main: older");
  });

  describe("when a rename stops halfway", () => {
    /** Makes every ref update after the first `passes` fail. */
    const failRefUpdates = (passes: number) =>
      sh(
        `printf '#!/bin/sh\\ncat >/dev/null\\n[ "$1" = prepared ] || exit 0\\n` +
          `n=$(cat passes); echo $((n - 1)) > passes; [ "$n" -gt 0 ]\\n' ` +
          `> .git/hooks/reference-transaction && chmod +x .git/hooks/reference-transaction && ` +
          `echo ${passes} > passes`,
      );
    const stashes = async () => {
      for (const n of ["a", "b"]) {
        await sh(`echo ${n} > f.txt`);
        await run(t.repo.stash(n, false));
      }
      // Oldest first, the order to store them back in.
      return (await sh("git stash list --format=%H")).split("\n").toReversed();
    };
    const backups = () => sh("git for-each-ref --format='%(objectname)' refs/gitdove/stash-backup");

    it("keeps and names the stashes it could not store back", async () => {
      const commits = await stashes();
      await failRefUpdates(2); // the backup and the drop
      const error = await fails(t.repo.stashRename("renamed", 1));
      expect(error._tag).toBe("CommandError");
      expect(error.message).toContain(`missing from the stash list: ${commits.join(" ")}.`);
      await sh("rm .git/hooks/reference-transaction");
      expect(await sh("git stash list")).toBe("");
      // They outlive gc, and go back as the error says.
      await sh("git gc -q --prune=now");
      expect((await backups()).split("\n").toSorted()).toEqual(commits.toSorted());
      for (const c of commits) await sh(`git stash store -m restored ${c}`);
      expect(await sh("git stash list --format=%H")).toBe(commits.toReversed().join("\n"));
    });

    it("names every stash it was to drop when the drop fails", async () => {
      // As when the connection is lost after the drop, before its result arrives.
      const commits = await stashes();
      await failRefUpdates(1); // the backup
      const error = await fails(t.repo.stashRename("renamed", 1));
      expect(error.message).toContain(`missing from the stash list: ${commits.join(" ")}.`);
      expect((await backups()).split("\n").toSorted()).toEqual(commits.toSorted());
    });

    it("leaves no backup once every stash is back", async () => {
      await stashes();
      await run(t.repo.stashRename("renamed", 1));
      expect(await sh("git stash list --format=%gs")).toBe("On main: b\nOn main: renamed");
      expect(await backups()).toBe("");
    });
  });

  it("treats paths as names, never as patterns", async () => {
    await sh(
      "mkdir pages && echo a > 'pages/[id].tsx' && echo b > pages/i.tsx && echo z > z && " +
        "echo c > ':z' && git add -A && git commit -qm pages && " +
        "echo A >> 'pages/[id].tsx' && echo B >> pages/i.tsx && echo Z >> z && echo C >> ':z' && " +
        "touch 'x[ab].log' xa.log xb.log",
    );
    await run(t.repo.stage(["pages/[id].tsx", ":z"]));
    expect((await run(t.repo.status())).staged.map((f) => f.path)).toEqual([
      ":z",
      "pages/[id].tsx",
    ]);
    const diff = await run(t.repo.diff({ kind: "unstaged", path: "pages/[id].tsx" }));
    expect(diff.hunks).toEqual([]);
    expect(added(await run(t.repo.diff({ kind: "staged", path: "pages/[id].tsx" })))).toEqual([
      "A",
    ]);
    await run(t.repo.unstage(["pages/[id].tsx"]));
    await run(t.repo.discard(["pages/[id].tsx"], ["x[ab].log"]));
    const st = await run(t.repo.status());
    expect(st.staged.map((f) => f.path)).toEqual([":z"]);
    expect(st.unstaged.map((f) => f.path)).toEqual(["pages/i.tsx", "xa.log", "xb.log", "z"]);
  });

  it("stages, unstages, discards and applies patches", async () => {
    await sh("printf 'A\\nb\\nc\\nD\\n' > f.txt && echo u > u.txt");
    await run(t.repo.stageAll());
    expect((await run(t.repo.status())).staged.map((f) => f.path)).toEqual(["f.txt", "u.txt"]);
    await run(t.repo.unstage(["u.txt"]));
    expect((await run(t.repo.status())).staged.map((f) => f.path)).toEqual(["f.txt"]);
    await run(t.repo.unstageAll());
    expect((await run(t.repo.status())).staged).toEqual([]);

    // Stage only the first hunk through a patch, then take it back out.
    const patch = "--- a/f.txt\n+++ b/f.txt\n@@ -1,4 +1,4 @@\n-a\n+A\n b\n c\n d\n";
    await run(t.repo.applyPatch(patch, { cached: true, reverse: false }));
    expect(await sh("git diff --cached --numstat")).toBe("1\t1\tf.txt");
    await run(t.repo.applyPatch(patch, { cached: true, reverse: true }));
    expect(await sh("git diff --cached --numstat")).toBe("");

    await run(t.repo.discard(["f.txt"], ["u.txt"]));
    const st = await run(t.repo.status());
    expect([st.staged, st.unstaged]).toEqual([[], []]);
    await run(t.repo.discard([], [])); // No-op.
  });

  it("unstages in a repository without commits", async () => {
    const fresh = `${t.root}/fresh${t.n}`;
    await sh(
      `mkdir '${fresh}' && cd '${fresh}' && git init -q -b main . && echo x > x.txt`,
      t.root,
    );
    const r = await open(fresh);
    await run(r.stageAll());
    expect((await run(r.status())).staged.map((f) => f.path)).toEqual(["x.txt"]);
    await run(r.unstage(["x.txt"]));
    expect((await run(r.status())).staged).toEqual([]);
    await run(r.stageAll());
    await run(r.unstageAll());
    expect((await run(r.status())).staged).toEqual([]);
    expect((await run(r.info())).head).toEqual({ branch: "main", hash: null, detached: false });
  });

  it("diffs commits, the index and the working tree", async () => {
    await sh("echo e >> f.txt && git add f.txt && echo w >> f.txt");
    const staged = await run(t.repo.diff({ kind: "staged", path: "f.txt" }));
    const unstaged = await run(t.repo.diff({ kind: "unstaged", path: "f.txt" }));
    const commit = await run(t.repo.diff({ kind: "commit", hash: await head(), path: "f.txt" }));
    expect([added(staged), added(unstaged), added(commit)]).toEqual([["e"], ["w"], ["d"]]);
    await sh("git mv f.txt g.txt && git commit -qm move");
    const renamed = await run(
      t.repo.diff({ kind: "commit", hash: await head(), path: "g.txt", oldPath: "f.txt" }),
    );
    expect(added(renamed)).toEqual(["e"]);
    await sh("echo u > u.txt");
    const untracked = await run(t.repo.diff({ kind: "unstaged", path: "u.txt", untracked: true }));
    expect(added(untracked)).toEqual(["u"]);
    const first = await sh("git rev-list --max-parents=0 HEAD");
    const rootDiff = await run(t.repo.diff({ kind: "commit", hash: first, path: "f.txt" }));
    expect(added(rootDiff)).toEqual(["a", "b", "c"]);
    expect((await fails(t.repo.diff({ kind: "commit", hash: "-x", path: "f.txt" })))._tag).toBe(
      "InvalidInputError",
    );
  });

  it("diffs for staging whatever the user's diff configuration", async () => {
    await sh(
      "git config diff.context 0 && git config diff.noprefix true && git config diff.external false && " +
        "printf '1\\n2\\n3\\n4\\n5\\n6\\n' > f.txt && git commit -qam six && " +
        "printf '1\\n2\\n3\\nfour\\n5\\n6\\n' > f.txt",
    );
    const d = await run(t.repo.diff({ kind: "unstaged", path: "f.txt" }));
    // Three lines of context, as `git apply` expects without --unidiff-zero.
    expect(d.hunks[0]!.lines.map((l) => l.kind)).toEqual([
      "context",
      "context",
      "context",
      "del",
      "add",
      "context",
      "context",
    ]);
  });

  it("says whether a file was created or deleted", async () => {
    await sh("chmod +x f.txt && git rm -q --cached f.txt && echo n > n.txt && git add n.txt");
    const deleted = await run(t.repo.diff({ kind: "staged", path: "f.txt" }));
    expect(deleted).toMatchObject({ deleted: true, mode: "100644" });
    const created = await run(t.repo.diff({ kind: "staged", path: "n.txt" }));
    expect(created).toMatchObject({ created: true, mode: "100644" });
    // A rename below the similarity threshold diffs as a deletion and an addition.
    await sh("git reset -q --hard && git rm -q f.txt && echo other > g.txt && git add g.txt");
    const renamed = await run(t.repo.diff({ kind: "staged", path: "g.txt", oldPath: "f.txt" }));
    expect(renamed.created).toBe(true);
    expect(added(renamed)).toEqual(["other"]);
  });

  it("compares commits, also from the empty tree", async () => {
    await sh(
      "echo x > x.txt && git add x.txt && git commit -qm x && echo y >> f.txt && git commit -qam y",
    );
    const tip = await head();
    const base = await sh("git rev-parse HEAD~2");
    const range = await run(t.repo.compare(base, tip));
    expect(range.base).toBe(base);
    expect(range.files.map((f) => [f.path, f.kind, f.additions])).toEqual([
      ["f.txt", "modified", 1],
      ["x.txt", "added", 1],
    ]);
    const all = await run(t.repo.compare(null, tip));
    expect(all.base).toMatch(/^[0-9a-f]{40}$/);
    expect(all.files.map((f) => f.path)).toEqual(["f.txt", "x.txt"]);
    expect((await fails(t.repo.compare("-x", tip)))._tag).toBe("InvalidInputError");

    // Diffs over the range, and from the empty tree.
    expect(
      added(await run(t.repo.diff({ kind: "commit", hash: tip, base, path: "f.txt" }))),
    ).toEqual(["y"]);
    const fromNothing = await run(
      t.repo.diff({ kind: "commit", hash: tip, base: all.base, path: "x.txt" }),
    );
    expect(added(fromNothing)).toEqual(["x"]);
    const versions = await run(
      t.repo.fileVersions({ kind: "commit", hash: tip, base, path: "x.txt" }),
    );
    expect(versions.old.kind).toBe("missing");
    expect(
      (await fails(t.repo.diff({ kind: "commit", hash: tip, base: "-x", path: "f.txt" })))._tag,
    ).toBe("InvalidInputError");
  });
});
