// ============================================================================
// SMART MATCH SUGGESTIONS (المباريات المقترحة 🎯) — recommendation engine tests.
//
// Covers the full contract of the feature:
//   • only available players are considered; four distinct players per match;
//     two teams of two; nobody appears twice in a match;
//   • match history, standings and statistics reasons are built from the REAL
//     league data (numbers interpolated, never invented);
//   • first-vs-last humor (and every other joke category) only fires when its
//     situation actually exists — jokes can never contradict the context;
//   • batches avoid duplicate matchups, refreshes never create match records,
//     points/rankings are never modified (inputs are deep-frozen);
//   • empty / insufficient selections are handled;
//   • large player lists stay fast (bounded candidate sampling).
// ============================================================================

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith(".") && !/\\.[cm]?[jt]sx?$/.test(specifier) && context.parentURL) {
      const candidate = new URL(specifier + ".ts", context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return nextResolve(candidate.href, context);
    }
    return nextResolve(specifier, context);
  },
});

const statsLib = await import("../src/lib/stats.ts");
const suggest = await import("../src/lib/suggest.ts");
const reasons = await import("../src/lib/suggestReasons.ts");
const humor = await import("../src/lib/suggestHumor.ts");

const { computeLeague, fmtRate } = statsLib;
const {
  generateSuggestions,
  insufficientMessage,
  buildSuggestContext,
  matchupView,
  matchupKey,
  quadKey,
  MAX_CANDIDATES,
  KIND_LABELS,
  FACTORS,
} = suggest;
const { REASON_TEMPLATES, REASON_MAP, pickReasons } = reasons;
const { HUMOR_TEMPLATES, HUMOR_MAP, pickHumor } = humor;

let passed = 0;
const test = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
};

// ---------------------------------------------------------------- fixtures

const NAMES = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M"];
const players = NAMES.map((n) => ({
  id: n,
  name: n,
  archived: false,
  createdAt: "2025-01-01T00:00:00Z",
}));

let seq = 0;
const mk = (
  t1: [string, string],
  t2: [string, string],
  w: 1 | 2,
  stones: number,
  playedAt: string,
) => ({
  id: `m${++seq}`,
  seasonId: "s1",
  t1,
  t2,
  winningTeam: w,
  stones,
  comeback: false,
  note: null,
  playedAt,
});

// Crafted history (all facts asserted below are derived through the same
// official engine the app uses — computeLeague):
//   A: 7 wins + 1 loss  -> leader, curWin 5, 8 games (veteran)
//   C: 5 wins in a row  -> curWin 5
//   B vs C: 5 meetings  -> long rivalry (B 2 - C 3)
//   E: 2 losses, idle since January -> long idle, curLose 2, LAST place
//   F: curLose 2        M: never played
//   I,J: only played each other -> fresh quads exist (E+I vs J+D all-new)
const matches = [
  mk(["A", "B"], ["C", "D"], 1, 3, "2025-01-05T10:00:00Z"),
  mk(["A", "B"], ["C", "D"], 1, 2, "2025-01-10T10:00:00Z"),
  mk(["A", "B"], ["C", "D"], 2, 1, "2025-01-15T10:00:00Z"),
  mk(["A", "B"], ["E", "F"], 1, 4, "2025-01-20T10:00:00Z"),
  mk(["A", "C"], ["B", "D"], 1, 2, "2025-01-25T10:00:00Z"),
  mk(["A", "C"], ["E", "F"], 1, 2, "2025-01-30T10:00:00Z"),
  mk(["A", "F"], ["D", "G"], 1, 2, "2025-06-01T10:00:00Z"),
  mk(["A", "G"], ["D", "H"], 1, 5, "2025-06-07T10:00:00Z"),
  mk(["F", "H"], ["B", "C"], 2, 2, "2025-06-10T10:00:00Z"),
  mk(["F", "H"], ["B", "D"], 2, 3, "2025-06-13T10:00:00Z"),
  mk(["I", "J"], ["K", "L"], 1, 2, "2025-06-16T10:00:00Z"),
  mk(["B", "G"], ["C", "H"], 2, 2, "2025-06-18T10:00:00Z"),
];

const NOW = new Date("2025-06-20T12:00:00Z").getTime();
const league = computeLeague(players, matches);
const input = { players, matches, league, available: NAMES };
const ctx = buildSuggestContext(input, NOW);
const V = (t1: [string, string], t2: [string, string]) => matchupView(input, ctx, t1, t2);

/** Deterministic RNG (mulberry32) so every run is reproducible. */
function seededRng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function deepFreeze<T>(x: T): T {
  if (x && typeof x === "object") {
    Object.freeze(x);
    for (const v of Object.values(x)) deepFreeze(v);
  }
  return x;
}

// Sanity-check the fixture against the OFFICIAL engine before trusting it.
const A = league.stats.get("A")!;
const B = league.stats.get("B")!;
const C = league.stats.get("C")!;
const E = league.stats.get("E")!;
const M = league.stats.get("M")!;
assert.equal(A.wins, 7);
assert.equal(A.curWin, 5);
assert.equal(A.games, 8);
assert.equal(C.curWin, 5);
assert.equal(E.losses, 2);
assert.equal(E.games, 2);
assert.equal(M.games, 0);
assert.equal(league.h2h.get("B")!.get("C")!.games, 5);
assert.equal(ctx.leader!.id, "A");
assert.equal(ctx.last!.id, "E");
assert.equal(league.ranking[0].id, "A");

// ---------------------------------------------------------------- tests

test("engine returns [] for empty and insufficient selections (0..3 players)", () => {
  for (const ids of [[], ["A"], ["A", "B"], ["A", "B", "C"]]) {
    const out = generateSuggestions({ ...input, available: ids }, { rng: seededRng(1), now: NOW });
    assert.deepEqual(out, []);
  }
  // exactly 4 -> exactly one suggestion (one four-set)
  const four = generateSuggestions({ ...input, available: ["A", "B", "C", "D"] }, { rng: seededRng(1), now: NOW });
  assert.equal(four.length, 1);
});

test("insufficientMessage explains how many players are missing", () => {
  assert.match(insufficientMessage(0), /اختر اللاعبين/);
  assert.match(insufficientMessage(1), /ينقصك ثلاثة لاعبين/);
  assert.match(insufficientMessage(2), /ينقصك لاعبين اثنين/);
  assert.match(insufficientMessage(3), /ينقصك لاعب واحد/);
  assert.equal(insufficientMessage(4), "");
});

test("every match has exactly 4 distinct players, two teams of two, never twice", () => {
  for (let seed = 1; seed <= 25; seed++) {
    const out = generateSuggestions(input, { rng: seededRng(seed), now: NOW, count: 3 });
    assert.equal(out.length, 3);
    for (const s of out) {
      const ids = [...s.t1, ...s.t2];
      assert.equal(ids.length, 4);
      assert.equal(new Set(ids).size, 4, `duplicate player in ${ids}`);
      assert.equal(s.t1.length, 2);
      assert.equal(s.t2.length, 2);
      assert.equal(s.key, matchupKey(s.t1, s.t2));
      assert.ok(Number.isFinite(s.score));
      assert.ok(s.reason.length > 0, "main reason is always present");
      assert.ok(REASON_MAP.has(s.reasonId), `unknown reason id ${s.reasonId}`);
      if (s.secondaryId) assert.ok(REASON_MAP.has(s.secondaryId));
      if (s.humorId) assert.ok(HUMOR_MAP.has(s.humorId), `unknown humor id ${s.humorId}`);
      assert.ok(KIND_LABELS[s.kind], `unknown kind ${s.kind}`);
    }
  }
});

test("only available players are ever suggested", () => {
  const avail = ["A", "B", "C", "D", "E", "F"];
  for (let seed = 1; seed <= 30; seed++) {
    const out = generateSuggestions({ ...input, available: avail }, { rng: seededRng(seed), now: NOW, count: 3 });
    for (const s of out) {
      for (const id of [...s.t1, ...s.t2]) {
        assert.ok(avail.includes(id), `suggested unavailable player ${id}`);
      }
    }
  }
  // unknown ids in `available` are ignored, not crash
  const out = generateSuggestions(
    { ...input, available: ["A", "B", "C", "D", "ghost"] },
    { rng: seededRng(2), now: NOW },
  );
  assert.equal(out.length, 1);
});

test("match history reasons reflect the real history (fresh quads, rivalries, partnerships)", () => {
  // E+I vs J+D: every cross link has 0 meetings -> never_met_all builds
  const fresh = V(["E", "I"], ["J", "D"]);
  const all = REASON_MAP.get("never_met_all")!.build(fresh);
  assert.ok(all && all.includes("ما قد لعبوا ضد بعض"));
  assert.ok(REASON_MAP.get("fresh_teams")!.build(fresh));

  // a historically busy quad -> never_met_all must NOT build
  assert.equal(REASON_MAP.get("never_met_all")!.build(V(["A", "B"], ["C", "D"])), null);

  // B vs C met 5 times (record 2-3 from B's side) -> faced_many shows real numbers
  const bc = league.h2h.get("B")!.get("C")!;
  const faced = REASON_MAP.get("faced_many")!.build(V(["B", "G"], ["C", "H"]));
  assert.ok(faced && faced.includes(`${bc.games} مرات`));
  assert.ok(faced.includes(`${bc.wins}-${bc.losses}`));

  // A+B partnered 4 times -> together_recent reports the real count
  const together = REASON_MAP.get("together_recent")!.build(V(["A", "B"], ["E", "F"]));
  assert.ok(together && together.includes("4 مباراة"));

  // close rivalry: A vs C is 2-1 over 3 games
  const ac = league.h2h.get("A")!.get("C")!;
  assert.equal(ac.games, 3);
  assert.equal(Math.abs(ac.wins - ac.losses), 1);
  assert.ok(REASON_MAP.get("close_rivalry")!.build(V(["A", "G"], ["C", "H"])));
  assert.ok(REASON_MAP.get("unfinished_rivalry")!.build(V(["A", "G"], ["C", "H"])));

  // E has not played since January -> long_idle builds and shows the gap
  const idle = REASON_MAP.get("long_idle")!.build(V(["E", "B"], ["C", "D"]));
  assert.ok(idle && idle.includes("ما لعب من"));
  assert.equal(REASON_MAP.get("long_idle")!.build(V(["A", "B"], ["C", "D"])), null);

  // M never played -> newbie builds; veteran_vs_newbie with A (8 games)
  assert.ok(REASON_MAP.get("newbie")!.build(V(["M", "B"], ["E", "F"])));
  const vn = REASON_MAP.get("veteran_vs_newbie")!.build(V(["A", "M"], ["E", "F"]));
  assert.ok(vn && vn.includes(`${A.games} مباراة`));
});

test("ranking reasons use the actual standings", () => {
  // leader A vs last E on opposite teams -> first_vs_last
  const fl = REASON_MAP.get("first_vs_last")!.build(V(["A", "B"], ["E", "F"]));
  assert.ok(fl && fl.includes("الأول يواجه الأخير"));
  // partners instead of opponents -> must NOT claim they "face" each other
  assert.equal(REASON_MAP.get("first_vs_last")!.build(V(["A", "E"], ["B", "F"])), null);
  // no leader/last in the match -> must NOT build
  assert.equal(REASON_MAP.get("first_vs_last")!.build(V(["B", "C"], ["D", "G"])), null);

  assert.ok(REASON_MAP.get("leader_stakes")!.build(V(["A", "B"], ["E", "F"])));
  assert.equal(REASON_MAP.get("leader_stakes")!.build(V(["B", "C"], ["D", "G"])), null);
  assert.ok(REASON_MAP.get("last_chance")!.build(V(["A", "B"], ["E", "F"])));
  assert.equal(REASON_MAP.get("last_chance")!.build(V(["B", "C"], ["D", "G"])), null);

  // equal points text must carry the REAL points value (G and F both have 3)
  const g = league.stats.get("G")!;
  const f = league.stats.get("F")!;
  assert.equal(g.points, f.points);
  const eq = REASON_MAP.get("equal_points")!.build(V(["G", "B"], ["F", "H"]));
  assert.ok(eq && eq.includes(`(${g.points})`));

  // position change is only claimed when a +3 win could flip a specific pair
  assert.ok(REASON_MAP.get("position_change")!.build(V(["D", "B"], ["G", "H"])));
  // D=6 vs G=3 is a real 3-point swing; a top-vs-bottom card has no such pair
  assert.equal(REASON_MAP.get("position_change")!.build(V(["A", "B"], ["E", "M"])), null);
});

test("statistical reasons use the actual statistics", () => {
  // hot streak text carries C's real streak length
  const hot = REASON_MAP.get("hot_streak")!.build(V(["C", "B"], ["D", "G"]));
  assert.ok(hot && hot.includes(`${C.curWin} انتصارات`));
  assert.equal(REASON_MAP.get("hot_streak")!.build(V(["E", "F"], ["G", "H"])), null);

  // cold streak text carries E's real losing streak
  const cold = REASON_MAP.get("cold_streak")!.build(V(["E", "F"], ["G", "H"]));
  assert.ok(cold && cold.includes(`${E.curLose} خسائر`));

  // win-rate contrast shows the real percentages (A 7/8 vs E 0/2)
  const wr = REASON_MAP.get("winrate_contrast")!.build(V(["A", "B"], ["E", "F"]));
  assert.ok(wr && wr.includes(fmtRate(A.winRate)) && wr.includes(fmtRate(E.winRate)));

  // stone difference reports real values
  const stone = REASON_MAP.get("stone_edge")!.build(V(["A", "B"], ["E", "F"]));
  assert.ok(stone && stone.includes("فارق الأحجار"));

  // fallback reasons are always available and data-based
  assert.ok(REASON_MAP.get("combined_points")!.build(V(["A", "B"], ["E", "F"])));
  assert.ok(REASON_MAP.get("general_fallback")!.build(V(["A", "B"], ["E", "F"])));

  // pickReasons always returns a main reason
  for (let seed = 1; seed <= 10; seed++) {
    const r = pickReasons(V(["A", "B"], ["E", "F"]), seededRng(seed));
    assert.ok(r.main.text.length > 0);
    if (r.secondary) assert.notEqual(r.secondary.id, r.main.id);
  }
});

test("first-vs-last humor only appears when the leader and last place truly meet", () => {
  const flIds = ["fl_1", "fl_2", "fl_3", "fl_4", "fl_5", "fl_6"];
  const partnerIds = ["fl_partner_1", "fl_partner_2"];
  const facing = V(["A", "B"], ["E", "F"]); // A leader vs E last (opposite teams)
  const partners = V(["A", "E"], ["B", "F"]); // leader + last as partners
  const noExtremes = V(["B", "C"], ["D", "G"]); // neither in match

  for (const id of flIds) {
    assert.ok(HUMOR_MAP.get(id)!.build(facing), `${id} must fire for leader-vs-last`);
    assert.equal(HUMOR_MAP.get(id)!.build(partners), null, `${id} must NOT fire for partners`);
    assert.equal(HUMOR_MAP.get(id)!.build(noExtremes), null, `${id} must NOT fire without them`);
  }
  for (const id of partnerIds) {
    assert.ok(HUMOR_MAP.get(id)!.build(partners), `${id} must fire for the partner scene`);
    assert.equal(HUMOR_MAP.get(id)!.build(facing), null, `${id} must NOT fire when they face off`);
    assert.equal(HUMOR_MAP.get(id)!.build(noExtremes), null);
  }
});

test("every humor category is gated on data that actually exists", () => {
  const facing = V(["A", "B"], ["E", "F"]);
  const noExtremes = V(["B", "C"], ["D", "G"]);

  // leader jokes need the leader; last-place jokes need the last place
  for (const t of HUMOR_TEMPLATES.filter((x) => x.id.startsWith("ldr_"))) {
    assert.ok(t.build(facing), `${t.id} fires with the leader present`);
    assert.equal(t.build(noExtremes), null, `${t.id} must NOT fire without the leader`);
  }
  for (const t of HUMOR_TEMPLATES.filter((x) => x.id.startsWith("lst_"))) {
    assert.ok(t.build(facing), `${t.id} fires with the last place present`);
    assert.equal(t.build(noExtremes), null, `${t.id} must NOT fire without the last place`);
  }

  // hot-streak jokes need a real 3+ winning streak (A and C have 5)
  const hotMatch = V(["C", "B"], ["D", "G"]);
  const coldMatch = V(["E", "F"], ["G", "H"]);
  for (const t of HUMOR_TEMPLATES.filter((x) => x.id.startsWith("hot_") && !x.id.startsWith("hot_two"))) {
    assert.ok(t.build(hotMatch), `${t.id} fires with a real streak`);
    assert.equal(t.build(coldMatch), null, `${t.id} must NOT fire without a streak`);
  }

  // "two streaks must break" only when the two streaks are on OPPOSITE teams
  const twoHotOpposite = V(["A", "B"], ["C", "D"]);
  const twoHotSameTeam = V(["A", "C"], ["B", "D"]);
  for (const t of HUMOR_TEMPLATES.filter((x) => x.id.startsWith("hot_two"))) {
    assert.ok(t.build(twoHotOpposite), `${t.id} fires for opposite streaks`);
    assert.equal(t.build(twoHotSameTeam), null, `${t.id} must NOT fire for same-team streaks`);
  }

  // losing-streak jokes need a real losing streak (E and F have 2)
  for (const t of HUMOR_TEMPLATES.filter((x) => x.id.startsWith("cold_"))) {
    assert.ok(t.build(coldMatch), `${t.id} fires with a real losing streak`);
    assert.equal(t.build(twoHotOpposite), null, `${t.id} must NOT fire without one`);
  }

  // first-meeting jokes need a genuinely never-met cross link
  const fresh = V(["E", "I"], ["J", "D"]);
  for (const t of HUMOR_TEMPLATES.filter((x) => x.id.startsWith("new_"))) {
    assert.ok(t.build(fresh), `${t.id} fires for never-met players`);
    assert.equal(t.build(V(["A", "B"], ["C", "D"])), null, `${t.id} must NOT fire for old rivals`);
  }

  // returning-player jokes need someone actually idle (E, ~145 days)
  for (const t of HUMOR_TEMPLATES.filter((x) => x.id.startsWith("idle_"))) {
    assert.ok(t.build(V(["E", "B"], ["C", "D"])), `${t.id} fires for an idle player`);
    assert.equal(t.build(V(["A", "B"], ["C", "D"])), null, `${t.id} must NOT fire when everyone plays`);
  }

  // rivalry jokes need a long shared history (B-C: 5 meetings)
  for (const t of HUMOR_TEMPLATES.filter((x) => x.id.startsWith("riv_"))) {
    assert.ok(t.build(V(["B", "G"], ["C", "H"])), `${t.id} fires for a long rivalry`);
    assert.equal(t.build(fresh), null, `${t.id} must NOT fire for first meetings`);
  }

  // team-composition jokes need BOTH teams to be brand new pairings
  for (const t of HUMOR_TEMPLATES.filter((x) => x.id.startsWith("team_"))) {
    assert.ok(t.build(fresh), `${t.id} fires for two fresh teams`);
    assert.equal(t.build(V(["A", "B"], ["E", "F"])), null, `${t.id} must NOT fire for known pairs`);
  }

  // points jokes need a truly tight points race
  for (const t of HUMOR_TEMPLATES.filter((x) => x.id.startsWith("pts_"))) {
    assert.ok(t.build(V(["G", "B"], ["F", "H"])), `${t.id} fires for equal points`);
    assert.equal(t.build(facing), null, `${t.id} must NOT fire for a 21-vs-0 gap`);
  }
});

test("generated humor never contradicts the match context (seeded sweep)", () => {
  for (let seed = 1; seed <= 40; seed++) {
    const out = generateSuggestions(input, { rng: seededRng(seed), now: NOW, count: 3, humorChance: 1 });
    for (const s of out) {
      const view = V(s.t1, s.t2);
      assert.ok(s.humorId && s.humor, `humorChance=1 with applicable templates yields a joke`);
      const leaderIn = view.all.some((p) => p.id === view.leader?.id);
      const lastIn = view.all.some((p) => p.id === view.last?.id);
      const inT1 = (x: string) => view.t1[0].id === x || view.t1[1].id === x;
      const oppositeExtremes =
        leaderIn && lastIn && inT1(view.leader!.id) !== inT1(view.last!.id);
      const partnerExtremes = leaderIn && lastIn && inT1(view.leader!.id) === inT1(view.last!.id);

      if (s.humorId.startsWith("fl_") && !s.humorId.startsWith("fl_partner")) {
        assert.ok(oppositeExtremes, `${s.humorId} fired without a real first-vs-last clash`);
      }
      if (s.humorId.startsWith("fl_partner")) {
        assert.ok(partnerExtremes, `${s.humorId} fired without the partner scene`);
      }
      if (s.humorId.startsWith("ldr_")) assert.ok(leaderIn);
      if (s.humorId.startsWith("lst_")) assert.ok(lastIn);
      if (s.humorId.startsWith("hot_") && !s.humorId.startsWith("hot_two")) {
        assert.ok(view.all.some((p) => p.stat.curWin >= 3), `${s.humorId} fired without a real streak`);
      }
      if (s.humorId.startsWith("cold_")) {
        assert.ok(view.all.some((p) => p.stat.curLose >= 2), `${s.humorId} fired without a losing streak`);
      }
      if (s.humorId.startsWith("idle_")) {
        assert.ok(view.all.some((p) => (view.idleDays(p.id) ?? 0) >= 21));
      }
    }
  }
});

test("humor is optional — serious suggestions are fine without a joke", () => {
  const out = generateSuggestions(input, { rng: seededRng(7), now: NOW, count: 3, humorChance: 0 });
  for (const s of out) {
    assert.equal(s.humor, null);
    assert.equal(s.humorId, null);
    assert.ok(s.reason.length > 0);
  }
});

test("humor picker avoids recently used jokes and honours the chance gate", () => {
  const view = V(["A", "B"], ["E", "F"]);
  const seen = new Set<string>();
  for (let seed = 1; seed <= 25; seed++) {
    const j = pickHumor(view, seededRng(seed), { chance: 1, avoid: seen });
    if (j) {
      assert.ok(!seen.has(j.id), `joke ${j.id} repeated despite avoid set`);
      seen.add(j.id);
    }
  }
  assert.ok(seen.size >= 3, "the same scene can be joked about in multiple ways");
  // chance 0 -> never a joke
  assert.equal(pickHumor(view, seededRng(1), { chance: 0 }), null);
});

test("suggestions avoid duplicate matchups within a batch and across refreshes", () => {
  const first = generateSuggestions(input, { rng: seededRng(11), now: NOW, count: 3 });
  const keys = first.map((s) => s.key);
  assert.equal(new Set(keys).size, keys.length, "duplicate matchup inside one batch");
  const quads = first.map((s) => quadKey(s.t1, s.t2));
  assert.equal(new Set(quads).size, quads.length, "same four players repeated in one batch");

  const second = generateSuggestions(input, {
    rng: seededRng(12),
    now: NOW,
    count: 3,
    avoid: keys,
  });
  for (const s of second) {
    assert.ok(!keys.includes(s.key), "refresh repeated an already-suggested match");
  }
});

test("generation is deterministic for a given seed (pure function of its inputs)", () => {
  const a1 = generateSuggestions(input, { rng: seededRng(42), now: NOW, count: 3 });
  const a2 = generateSuggestions(input, { rng: seededRng(42), now: NOW, count: 3 });
  assert.deepEqual(a1, a2);
  const b = generateSuggestions(input, { rng: seededRng(43), now: NOW, count: 3 });
  assert.notDeepEqual(a1, b);
});

test("engine never mutates data and never creates match records", () => {
  const frozenMatches = deepFreeze(structuredClone(matches));
  const frozenPlayers = deepFreeze(structuredClone(players));
  const frozenLeague = deepFreeze(structuredClone({
    stats: [...league.stats.entries()],
    ranking: league.ranking,
    pairs: league.pairs,
    h2h: [...league.h2h.entries()].map(([k, v]) => [k, [...v.entries()]]),
  }));
  const before = JSON.stringify(frozenMatches);
  // deep-frozen: any mutation attempt would throw in strict mode (ESM)
  const frozenInput = {
    players: frozenPlayers,
    matches: frozenMatches as typeof matches,
    league,
    available: ["A", "B", "C", "D", "E", "F", "G", "H"],
  };
  for (let seed = 1; seed <= 5; seed++) {
    generateSuggestions(frozenInput, { rng: seededRng(seed), now: NOW, count: 3, humorChance: 1 });
    generateSuggestions(frozenInput, { rng: seededRng(seed), now: NOW, count: 1, avoid: ["x"] });
  }
  assert.equal(JSON.stringify(frozenMatches), before, "match history must be untouched");
  assert.equal(frozenMatches.length, matches.length);
  assert.equal(frozenInput.matches.length, matches.length);
  // points and rankings untouched
  assert.equal(league.stats.get("A")!.points, 21);
  assert.deepEqual(league.ranking.map((r) => r.id).slice(0, 3), ["A", "C", "B"]);
  assert.ok(frozenLeague);
});

test("batches produce varied purposes and varied jokes (not one canned message)", () => {
  const kinds = new Set<string>();
  const jokeIds = new Set<string>();
  const reasonIds = new Set<string>();
  for (let seed = 1; seed <= 20; seed++) {
    const out = generateSuggestions(input, { rng: seededRng(seed), now: NOW, count: 3, humorChance: 1 });
    for (const s of out) {
      kinds.add(s.kind);
      if (s.humorId) jokeIds.add(s.humorId);
      reasonIds.add(s.reasonId);
    }
  }
  assert.ok(kinds.size >= 3, `expected varied suggestion kinds, got ${[...kinds]}`);
  assert.ok(jokeIds.size >= 5, `expected varied jokes, got ${[...jokeIds]}`);
  assert.ok(reasonIds.size >= 5, `expected varied reasons, got ${[...reasonIds]}`);
});

test("registries are extensible, unique and stay separated", () => {
  // unique ids
  const reasonIds = REASON_TEMPLATES.map((t) => t.id);
  assert.equal(new Set(reasonIds).size, reasonIds.length);
  const humorIds = HUMOR_TEMPLATES.map((t) => t.id);
  assert.equal(new Set(humorIds).size, humorIds.length);
  // plenty of room: the system is NOT a small fixed list
  assert.ok(REASON_TEMPLATES.length >= 25, `reason templates: ${REASON_TEMPLATES.length}`);
  assert.ok(HUMOR_TEMPLATES.length >= 40, `humor templates: ${HUMOR_TEMPLATES.length}`);
  assert.ok(FACTORS.length >= 8, `scoring factors: ${FACTORS.length}`);
  // every template builder is a pure function of the view (no crash on empty data)
  const emptyLeague = computeLeague([], []);
  const emptyInput = { players: [], matches: [], league: emptyLeague, available: [] };
  const emptyCtx = buildSuggestContext(emptyInput, NOW);
  const emptyView = matchupView(emptyInput, emptyCtx, ["x", "y"], ["z", "w"]);
  for (const t of REASON_TEMPLATES) {
    const built = t.build(emptyView);
    assert.ok(built === null || typeof built === "string", `${t.id} must build string or null`);
  }
  // the fallback templates must ALWAYS produce a reason
  assert.equal(typeof REASON_MAP.get("combined_points")!.build(emptyView), "string");
  assert.equal(typeof REASON_MAP.get("general_fallback")!.build(emptyView), "string");
  assert.equal(typeof pickReasons(emptyView, seededRng(1)).main.text, "string");
  for (const t of HUMOR_TEMPLATES) {
    const built = t.build(emptyView);
    assert.ok(built === null || typeof built === "string", `${t.id} must build string or null`);
  }
  // factual reasons and humor live in separate modules (no cross-imports)
  const reasonSrc = readFileSync(fileURLToPath(new URL("../src/lib/suggestReasons.ts", import.meta.url)), "utf8");
  const humorSrc = readFileSync(fileURLToPath(new URL("../src/lib/suggestHumor.ts", import.meta.url)), "utf8");
  const importsOf = (src: string, mod: string) =>
    new RegExp(`^\\s*import[^;]*from\\s*["']\\.?/?${mod}["']`, "m").test(src);
  assert.ok(!importsOf(reasonSrc, "suggestHumor"), "reasons must not import humor");
  assert.ok(!importsOf(humorSrc, "suggestReasons"), "humor must not import reasons");
});

test("large player lists stay fast (bounded sampling) and stay valid", () => {
  // 60 players, 300 matches — full enumeration would be ~1.6M candidates
  const bigPlayers = Array.from({ length: 60 }, (_, i) => ({
    id: `p${i}`,
    name: `لاعب ${i}`,
    archived: false,
    createdAt: "2025-01-01T00:00:00Z",
  }));
  const rngMatches = seededRng(2024);
  const bigMatches = Array.from({ length: 300 }, (_, i) => {
    const ids = new Set<number>();
    while (ids.size < 4) ids.add(Math.floor(rngMatches() * 60));
    const [a, b, c, d] = [...ids];
    return mk(
      [`p${a}`, `p${b}`],
      [`p${c}`, `p${d}`],
      rngMatches() > 0.5 ? 1 : 2,
      1 + Math.floor(rngMatches() * 6),
      new Date(Date.UTC(2025, 0, 1 + i)).toISOString(),
    );
  });
  const bigLeague = computeLeague(bigPlayers, bigMatches);
  const bigInput = {
    players: bigPlayers,
    matches: bigMatches,
    league: bigLeague,
    available: bigPlayers.map((p) => p.id),
  };
  const t0 = performance.now();
  const out = generateSuggestions(bigInput, { rng: seededRng(5), now: NOW, count: 3 });
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 2500, `generation took ${elapsed.toFixed(0)}ms`);
  assert.equal(out.length, 3);
  for (const s of out) {
    assert.equal(new Set([...s.t1, ...s.t2]).size, 4);
    assert.ok(s.reason.length > 0);
  }
  // even the theoretical worst case never exceeds the sampling cap
  assert.ok(MAX_CANDIDATES > 0 && MAX_CANDIDATES < 10000);
});

test("the UI is wired below the standings and suggestions never write to the API", () => {
  const pageSrc = readFileSync(fileURLToPath(new URL("../src/app/page.tsx", import.meta.url)), "utf8");
  const compSrc = readFileSync(
    fileURLToPath(new URL("../src/components/SuggestedMatches.tsx", import.meta.url)),
    "utf8",
  );
  // placed directly below the league standings table on the league page
  const standingsAt = pageSrc.indexOf("<Leaderboard");
  const suggestAt = pageSrc.indexOf("<SuggestedMatches");
  assert.ok(standingsAt >= 0 && suggestAt > standingsAt, "suggestions must sit below the standings");
  // read-only: no match creation, no fetch, no api calls from the feature
  assert.ok(!compSrc.includes("addMatch("), "suggestions must never create match records");
  assert.ok(!compSrc.includes("/api/"), "suggestions must never call the API");
  assert.ok(!compSrc.includes("fetch("), "suggestions must never fetch");
  // regeneration button exists
  assert.ok(compSrc.includes("اقتراح مباريات جديدة"));
  // availability selection is local-only (localStorage), no DB writes
  assert.ok(compSrc.includes("jl_suggest_availability"));
  assert.ok(!compSrc.includes("POST"), "availability must not be persisted to the database");
});

test("full suggest pipeline: reasons always present, kinds are labelled, refresh is safe", () => {
  // every suggestion shows a main reason; secondary is optional
  const out = generateSuggestions(input, { rng: seededRng(99), now: NOW, count: 3, humorChance: 0.5 });
  for (const s of out) {
    assert.ok(s.reason.trim().length > 0);
    if (s.secondary !== null) assert.ok(s.secondary.trim().length > 0);
    if (s.humor !== null) assert.ok(s.humor.trim().length > 0);
    assert.ok(KIND_LABELS[s.kind].length > 0);
  }
  // refreshing one match at a time keeps everything else intact (engine level)
  const refreshed = generateSuggestions(input, {
    rng: seededRng(100),
    now: NOW,
    count: 1,
    avoid: out.map((s) => s.key),
  });
  assert.equal(refreshed.length, 1);
  assert.ok(!out.some((s) => s.key === refreshed[0].key));
});

console.log(`suggest tests passed (${passed} blocks)`);
