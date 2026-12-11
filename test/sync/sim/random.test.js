const { schedule } = require("./simulator");
const base = Number(process.env.SAMMA_SIM_SEED ?? 1138);
const runs = Number(process.env.SAMMA_SIM_RUNS ?? 5);
if (!Number.isInteger(runs) || runs < 1 || !Number.isSafeInteger(base))
  throw new Error("Expected integer seed and positive run count");
const seeds = Array.from({ length: runs }, (_, i) => (base + i) >>> 0);
// Keep the recovery, tombstone, shared variant, undo and clone regressions
// in the default suite. An explicit seed range always runs exactly that range.
if (process.env.SAMMA_SIM_SEED == null && process.env.SAMMA_SIM_RUNS == null)
  seeds.push(
    9,
    33,
    139,
    147,
    163,
    480,
    619,
    4263,
    4291,
    777846,
    8675367,
    2718341,
    12345707,
    87654351
  );
for (const seed of seeds) {
  const openingAction = ["claim stand-in", "move device notes", "restore note", "restore folder"][
    seed % 4
  ];
  const signedOut = seed % 4 < 2;
  schedule(
    "seeded schedule " + seed,
    seed,
    async (s, a, b) => {
      if (signedOut) await s.claimAndResume(a, openingAction);
      else
        await s.restoreFrozen(
          s.pickPlacement([a, b]),
          openingAction === "restore note" ? "note" : "folder"
        );
      const summary = {
        enhanced_content: "Summary",
        enhancement_prompt: null,
        enhancement_template_id: null,
        enhanced_at_content_hash: null,
      };
      const mover = s.pickPlacement([a, b]);
      const placed = s.create(mover);
      await s.push(mover);
      const action = s.pickPlacement([
        "user team",
        "user team and back",
        "same-account Private",
        "other-account Private",
        "legacy team",
      ]);
      s.create(a, "note", { summary });
      s.create(b, "folder");
      const spaceStep = s.pickPlacement(Array.from({ length: 52 }, (_, i) => i));
      const accountStep = s.pickPlacement(Array.from({ length: 52 }, (_, i) => i));
      let paused, resume;
      for (let step = 0; step < 52; step++) {
        if (step === accountStep) {
          paused = s.pickPlacement(s.macs);
          resume = await s.accountChange(
            paused,
            s.macs.find((mac) => mac !== paused)
          );
        }
        if (resume && step === accountStep + 3) {
          await resume();
          paused = resume = null;
        }
        if (
          step === spaceStep &&
          mover !== paused &&
          s.row(mover, placed) &&
          !s.row(mover, placed).deleted
        )
          await s.spaceAction(mover, placed, action);
        const active = s.macs.filter((mac) => mac !== paused);
        const mac = s.pick(active);
        const others = active.filter((m) => m !== mac);
        const live = s.rows(mac).filter((row) => !row.deleted);
        const note = s.pick(live.filter((row) => row.entity === "note"));
        const folder = s.pick(live.filter((row) => row.entity === "folder"));
        const actions = [
          "push",
          "pull",
          "push",
          "pull",
          "fault",
          "crash",
          "create",
          "folder",
          "clock",
        ];
        if (s.macs.length === 2) actions.push("clone");
        if (note) actions.push("title", "body", "clear", "deleteNote", "move");
        if (note && mac.history.has(note.id)) actions.push("undo");
        if (folder) actions.push("deleteFolder");
        switch (s.pick(actions)) {
          case "push":
            await s.push(mac);
            break;
          case "pull":
            await s.pull(mac);
            break;
          case "fault": {
            const peer = s.pick(others);
            if (!peer) {
              await s.push(mac, s.pick(["drop", "lose", "duplicate"]));
              break;
            }
            await s.push(
              mac,
              s.pick([
                "drop",
                "lose",
                "duplicate",
                { beforeCommit: () => s.pull(peer) },
                async () => {
                  s.create(peer);
                  await s.push(peer);
                },
              ])
            );
            break;
          }
          case "crash":
            await s.crash(mac);
            break;
          case "clone":
            await s.addMac("Clone", mac);
            break;
          case "clock":
            s.mark(mac, "clock jump");
            s.time += s.pick([-60000, 3600000]);
            break;
          case "create":
            s.create(mac, "note", { summary });
            break;
          case "folder":
            s.create(mac, "folder");
            break;
          case "title":
            s.edit(mac, note.id, "title", "Title at step " + step);
            break;
          case "body":
            s.edit(mac, note.id, "body", "Typed at step " + step);
            break;
          case "clear":
            s.edit(mac, note.id, "summary", undefined);
            break;
          case "deleteNote":
            s.remove(mac, note.id);
            break;
          case "deleteFolder":
            s.remove(mac, folder.id);
            break;
          case "move":
            s.edit(mac, note.id, "folder_id", folder?.id);
            break;
          case "undo":
            s.undo(mac, note.id);
            break;
        }
      }
      if (resume) await resume();
    },
    { signedOut }
  );
}
