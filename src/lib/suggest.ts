// ============================================================================
// SMART MATCH SUGGESTIONS (المباريات المقترحة 🎯) — pure recommendation engine.
//
// Given the registered players, the match history and the already-computed
// league ranking, this module suggests interesting four-player Jackaroo
// matches (two teams of two) using only the players the user marked as
// available. Everything here is pure and in-memory: no database queries, no
// network, no match records are ever created — suggestions stay suggestions
// until the user records a match through the existing workflow.
//
// Architecture (all registries are plain arrays — adding entries extends the
// engine without touching it):
//   - FACTORS         … modular scoring factors (novelty, balance, ranking…)
//   - suggestReasons  … factual, data-driven reason templates (separated!)
//   - suggestHumor    … context-aware humorous one-liners (separated!)
//
// The official league scoring/ranking formula lives in `stats.ts` and is never
// duplicated or changed here — we only READ its output.
// ============================================================================

import {
  sortMatches,
  type H2H,
  type League,
  type MatchRec,
  type PairStat,
  type PStat,
  type PlayerRec,
} from "./stats";
import { pickReasons, type ReasonTag } from "./suggestReasons";
import { pickHumor } from "./suggestHumor";

// ---------------------------------------------------------------- public types

export type SuggestionKind =
  | "competitive"
  | "novel"
  | "unusual"
  | "ranking"
  | "rivalry"
  | "streak"
  | "chemistry"
  | "fun";

export const KIND_LABELS: Record<SuggestionKind, string> = {
  competitive: "🔥 مواجهة متقاربة",
  novel: "✨ شكل جديد",
  unusual: "🎲 تركيبة غريبة",
  ranking: "⚔️ معركة ترتيب",
  rivalry: "⚡ مواجهة مرتقبة",
  streak: "🔥 سلاسل مشتعلة",
  chemistry: "🤝 شراكة متجانسة",
  fun: "😂 للمتعة",
};

/** One player enriched with everything the reason/humor builders may need. */
export interface PlayerView {
  id: string;
  name: string;
  stat: PStat;
  rank: number; // 1-based league rank among played players, 0 = not ranked
}

/** Read-only view of one concrete four-player matchup. */
export interface MatchupView {
  t1: [PlayerView, PlayerView];
  t2: [PlayerView, PlayerView];
  all: PlayerView[];
  pairT1: PairStat | null;
  pairT2: PairStat | null;
  /** Head-to-head record between two players (opponents only; null = never met). */
  h2h: (aId: string, bId: string) => H2H | null;
  /** Whole days since the player last played (null = never). */
  idleDays: (id: string) => number | null;
  /** Whole days since two players last appeared in the same match (null = never). */
  pairIdleDays: (aId: string, bId: string) => number | null;
  /** Current league leader (rank #1 with ≥ 1 match), if any. */
  leader: PlayerView | null;
  /** Current last place among players who played (matches chaos spotlight). */
  last: PlayerView | null;
  totalMatches: number;
}

export interface Suggestion {
  /** Canonical matchup key (team order and player order inside teams ignored). */
  key: string;
  t1: [string, string];
  t2: [string, string];
  kind: SuggestionKind;
  score: number;
  /** Main factual reason (always present). */
  reason: string;
  reasonId: string;
  /** Optional secondary factual reason. */
  secondary: string | null;
  secondaryId: string | null;
  /** Optional humorous line — never contradicts the real data. */
  humor: string | null;
  humorId: string | null;
}

export interface SuggestInput {
  players: PlayerRec[];
  matches: MatchRec[];
  league: League;
  /** Player ids the user marked as available right now. */
  available: string[];
}

export interface SuggestOptions {
  /** How many suggestions to produce (default 3). */
  count?: number;
  /** Injectable randomness — tests pass a seeded generator. */
  rng?: () => number;
  /** Matchup keys to avoid (recently shown / currently on screen). */
  avoid?: Iterable<string>;
  /** Humor template ids that were used recently (anti-repetition). */
  recentJokes?: Iterable<string>;
  /** "Now" in epoch ms — tests pin this for idle computations. */
  now?: number;
  /** Probability that a suggestion carries a joke (default 0.55). */
  humorChance?: number;
}

export const REQUIRED_PLAYERS = 4;
/** Upper bound on scored candidates — keeps huge player lists fast. */
export const MAX_CANDIDATES = 2600;

// ---------------------------------------------------------------- key helpers

export const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

const teamKey = (a: string, b: string) => pairKey(a, b);

/**
 * Canonical identity of a matchup: the same two teams facing each other share
 * one key regardless of which side is "team one" or how players are ordered.
 */
export function matchupKey(t1: [string, string], t2: [string, string]): string {
  const x = teamKey(t1[0], t1[1]);
  const y = teamKey(t2[0], t2[1]);
  return x < y ? `${x}::${y}` : `${y}::${x}`;
}

/** Identity of just the four players (ignores how they are split into teams). */
export function quadKey(t1: [string, string], t2: [string, string]): string {
  return [t1[0], t1[1], t2[0], t2[1]].sort().join("|");
}

// ---------------------------------------------------------------- context

export interface SuggestContext {
  stat: Map<string, PStat>;
  rank: Map<string, number>;
  h2h: Map<string, Map<string, H2H>>;
  pairs: Map<string, PairStat>;
  lastPlayed: Map<string, number>;
  pairLast: Map<string, number>;
  now: number;
  totalMatches: number;
  leader: PlayerView | null;
  last: PlayerView | null;
}

const ZERO_STAT = (id: string): PStat => ({
  id,
  rank: 0,
  games: 0,
  wins: 0,
  losses: 0,
  points: 0,
  winRate: null,
  stoneDiff: 0,
  avgStoneDiff: null,
  curWin: 0,
  maxWin: 0,
  curLose: 0,
  maxLose: 0,
  last5: [],
  dominantWins: 0,
  comebackWins: 0,
  partnerCount: 0,
  partners: [],
  results: [],
});

/**
 * One linear preprocessing pass over the data — every candidate lookup after
 * this is O(1). Called once per suggestion batch, never per combination.
 */
export function buildSuggestContext(input: SuggestInput, now = Date.now()): SuggestContext {
  const stat = new Map<string, PStat>();
  for (const p of input.players) stat.set(p.id, input.league.stats.get(p.id) ?? ZERO_STAT(p.id));
  for (const [id, s] of input.league.stats) if (!stat.has(id)) stat.set(id, s);

  const rank = new Map<string, number>();
  for (const r of input.league.ranking) rank.set(r.id, r.rank);

  const lastPlayed = new Map<string, number>();
  const pairLast = new Map<string, number>();
  for (const m of sortMatches(input.matches)) {
    const t = new Date(m.playedAt).getTime();
    for (const id of [m.t1[0], m.t1[1], m.t2[0], m.t2[1]]) {
      if (t > (lastPlayed.get(id) ?? -Infinity)) lastPlayed.set(id, t);
    }
    for (const [a, b] of [
      [m.t1[0], m.t1[1]],
      [m.t2[0], m.t2[1]],
    ] as const) {
      const k = pairKey(a, b);
      if (t > (pairLast.get(k) ?? -Infinity)) pairLast.set(k, t);
    }
  }

  // Leader / last place mirror the app-wide spotlight semantics (chaos.ts).
  const played = input.league.ranking.filter((r) => r.games > 0);
  const nameOf = new Map(input.players.map((p) => [p.id, p.name]));
  const viewOfStat = (s: PStat): PlayerView => ({
    id: s.id,
    name: nameOf.get(s.id) ?? s.id,
    stat: s,
    rank: s.rank,
  });
  const leader = played.length > 0 ? viewOfStat(played[0]) : null;
  const last = played.length >= 2 ? viewOfStat(played[played.length - 1]) : null;

  return {
    stat,
    rank,
    h2h: input.league.h2h,
    pairs: new Map(input.league.pairs.map((p) => [pairKey(p.a, p.b), p])),
    lastPlayed,
    pairLast,
    now,
    totalMatches: input.matches.length,
    leader,
    last,
  };
}

// ---------------------------------------------------------------- matchup view

function h2hBetween(ctx: SuggestContext, a: string, b: string): H2H | null {
  return ctx.h2h.get(a)?.get(b) ?? null;
}

function daysBetween(now: number, t: number | undefined): number | null {
  if (t === undefined) return null;
  return Math.max(0, Math.floor((now - t) / 86_400_000));
}

/**
 * Build the read-only view of one concrete matchup. Exported so tests (and
 * future factors) can analyse a matchup directly.
 */
export function matchupView(
  input: SuggestInput,
  ctx: SuggestContext,
  t1: [string, string],
  t2: [string, string],
): MatchupView {
  const nameOf = new Map(input.players.map((p) => [p.id, p.name]));
  const pv = (id: string): PlayerView => {
    const s = ctx.stat.get(id) ?? ZERO_STAT(id);
    return { id, name: nameOf.get(id) ?? id, stat: s, rank: ctx.rank.get(id) ?? 0 };
  };
  const a = pv(t1[0]);
  const b = pv(t1[1]);
  const c = pv(t2[0]);
  const d = pv(t2[1]);
  return {
    t1: [a, b],
    t2: [c, d],
    all: [a, b, c, d],
    pairT1: ctx.pairs.get(pairKey(t1[0], t1[1])) ?? null,
    pairT2: ctx.pairs.get(pairKey(t2[0], t2[1])) ?? null,
    h2h: (x, y) => h2hBetween(ctx, x, y),
    idleDays: (id) => daysBetween(ctx.now, ctx.lastPlayed.get(id)),
    pairIdleDays: (x, y) => daysBetween(ctx.now, ctx.pairLast.get(pairKey(x, y))),
    leader: ctx.leader,
    last: ctx.last,
    totalMatches: ctx.totalMatches,
  };
}

// ---------------------------------------------------------------- view helpers

/** The four cross-team links (each team-one player vs each team-two player). */
export function crossLinks(m: MatchupView): { a: PlayerView; b: PlayerView; h: H2H | null }[] {
  const out: { a: PlayerView; b: PlayerView; h: H2H | null }[] = [];
  for (const a of m.t1)
    for (const b of m.t2) out.push({ a, b, h: m.h2h(a.id, b.id) });
  return out;
}

export const sameTeam = (m: MatchupView, aId: string, bId: string): boolean =>
  (m.t1[0].id === aId || m.t1[1].id === aId) && (m.t1[0].id === bId || m.t1[1].id === bId) ||
  (m.t2[0].id === aId || m.t2[1].id === aId) && (m.t2[0].id === bId || m.t2[1].id === bId);

export const inMatch = (m: MatchupView, id: string | null | undefined): boolean =>
  !!id && m.all.some((p) => p.id === id);

const clamp01 = (x: number) => Math.max(0, Math.min(1, x));

// ---------------------------------------------------------------- scoring factors

/**
 * A scoring factor is a tiny pure function over one matchup. `score` returns
 * 0..1 relevance; `weight` scales its importance; `kind` labels what sort of
 * match it promotes. Add a new factor here — the engine picks it up
 * automatically, no other file needs to change.
 */
export interface ScoreFactor {
  id: string;
  kind: SuggestionKind;
  weight: number;
  score: (m: MatchupView) => number;
}

export const FACTORS: ScoreFactor[] = [
  {
    id: "novel_never_met",
    kind: "novel",
    weight: 1.2,
    score: (m) => {
      const links = crossLinks(m);
      const fresh = links.filter((l) => !l.h || l.h.games === 0).length;
      return clamp01(fresh / 4 + (fresh === 4 ? 0.25 : 0));
    },
  },
  {
    id: "fresh_teams",
    kind: "novel",
    weight: 1.0,
    score: (m) => {
      const s1 = m.pairT1 ? (m.pairT1.games <= 1 ? 0.25 : 0) : 0.5;
      const s2 = m.pairT2 ? (m.pairT2.games <= 1 ? 0.25 : 0) : 0.5;
      return clamp01(s1 + s2);
    },
  },
  {
    id: "balance",
    kind: "competitive",
    weight: 1.15,
    score: (m) => {
      const pts1 = m.t1[0].stat.points + m.t1[1].stat.points;
      const pts2 = m.t2[0].stat.points + m.t2[1].stat.points;
      const wr = (p: PlayerView) => p.stat.winRate ?? 0.5;
      const wr1 = (wr(m.t1[0]) + wr(m.t1[1])) / 2;
      const wr2 = (wr(m.t2[0]) + wr(m.t2[1])) / 2;
      return clamp01(0.6 * (1 - Math.abs(pts1 - pts2) / 12) + 0.4 * (1 - Math.abs(wr1 - wr2) * 2));
    },
  },
  {
    id: "rank_gap",
    kind: "ranking",
    weight: 1.0,
    score: (m) => {
      const ranks = m.all.map((p) => p.rank).filter((r) => r > 0);
      if (ranks.length < 2) return 0;
      const gap = Math.max(...ranks) - Math.min(...ranks);
      const extremes = inMatch(m, m.leader?.id) && inMatch(m, m.last?.id);
      return clamp01(gap / 8 + (extremes ? 0.5 : 0));
    },
  },
  {
    id: "position_battle",
    kind: "ranking",
    weight: 1.1,
    score: (m) => {
      let best = 0;
      for (const l of crossLinks(m)) {
        const d = Math.abs(l.a.stat.points - l.b.stat.points);
        if (d <= 2) best = Math.max(best, 1 - d / 3);
        const ra = l.a.rank;
        const rb = l.b.rank;
        if (ra > 0 && rb > 0 && Math.abs(ra - rb) === 1) best = Math.max(best, 0.85);
      }
      return clamp01(best);
    },
  },
  {
    id: "stakes",
    kind: "ranking",
    weight: 0.95,
    score: (m) => {
      // A win is +3 points: anyone within 3 points of a cross-team player can
      // flip positions after this match.
      for (const l of crossLinks(m)) {
        const d = l.a.stat.points - l.b.stat.points;
        if (d >= 0 && d <= 3) return 1;
        if (d < 0 && d >= -3) return 1;
      }
      return 0;
    },
  },
  {
    id: "streaks",
    kind: "streak",
    weight: 1.05,
    score: (m) => {
      const hot = m.all.filter((p) => p.stat.curWin >= 2);
      const cold = m.all.filter((p) => p.stat.curLose >= 2);
      let s = 0;
      if (hot.length > 0) s = Math.max(s, 0.55 + Math.min(0.45, (hot[0].stat.curWin - 2) * 0.15));
      if (cold.length > 0) s = Math.max(s, 0.5);
      if (hot.length >= 2) s = 1;
      return clamp01(s);
    },
  },
  {
    id: "rivalry",
    kind: "rivalry",
    weight: 1.0,
    score: (m) => {
      let best = 0;
      for (const l of crossLinks(m)) {
        const g = l.h?.games ?? 0;
        if (g >= 3) {
          let s = Math.min(1, 0.4 + (g - 3) * 0.15);
          const net = Math.abs((l.h?.wins ?? 0) - (l.h?.losses ?? 0));
          if (net <= 1) s = Math.min(1, s + 0.3);
          best = Math.max(best, s);
        }
      }
      return best;
    },
  },
  {
    id: "chemistry",
    kind: "chemistry",
    weight: 0.9,
    score: (m) => {
      const good = (p: PairStat | null) => !!p && p.games >= 2 && (p.winRate ?? 0) >= 0.6;
      const g1 = good(m.pairT1);
      const g2 = good(m.pairT2);
      if (g1 && g2) return 1;
      if (g1 || g2) return 0.65;
      return 0;
    },
  },
  {
    id: "returning",
    kind: "fun",
    weight: 0.85,
    score: (m) => {
      let best = 0;
      for (const p of m.all) {
        const d = m.idleDays(p.id);
        if (d !== null && d >= 14) best = Math.max(best, 0.5 + Math.min(0.5, (d - 14) / 30));
      }
      return best;
    },
  },
  {
    id: "unusual_mix",
    kind: "unusual",
    weight: 0.9,
    score: (m) => {
      // "Odd couple" teams: a huge rank/points gap INSIDE one team.
      const odd = (x: PlayerView, y: PlayerView) => {
        const ranks = [x.rank, y.rank].filter((r) => r > 0);
        const pts = Math.abs(x.stat.points - y.stat.points);
        return (ranks.length === 2 && Math.abs(ranks[0] - ranks[1]) >= 6) || pts >= 9;
      };
      const o1 = odd(m.t1[0], m.t1[1]);
      const o2 = odd(m.t2[0], m.t2[1]);
      if (o1 && o2) return 1;
      if (o1 || o2) return 0.6;
      return 0;
    },
  },
  {
    id: "veteran_newbie",
    kind: "unusual",
    weight: 0.8,
    score: (m) => {
      const games = m.all.map((p) => p.stat.games);
      const veteran = Math.max(...games) >= 8;
      const newbie = games.some((g) => g <= 1);
      return veteran && newbie ? 1 : 0;
    },
  },
];

export const FACTOR_MAP = new Map(FACTORS.map((f) => [f.id, f]));

// ---------------------------------------------------------------- candidates

interface Candidate {
  key: string;
  quad: string;
  t1: [string, string];
  t2: [string, string];
  view: MatchupView;
  score: number;
  kind: SuggestionKind;
}

const comb4 = (n: number) => (n < 4 ? 0 : (n * (n - 1) * (n - 2) * (n - 3)) / 24);

function enumerateCandidates(avail: string[], rng: () => number): { t1: [string, string]; t2: [string, string] }[] {
  const n = avail.length;
  const out = new Map<string, { t1: [string, string]; t2: [string, string] }>();
  const add = (t1: [string, string], t2: [string, string]) => {
    const k = matchupKey(t1, t2);
    if (!out.has(k)) out.set(k, { t1, t2 });
  };
  const total = 3 * comb4(n);
  if (total <= MAX_CANDIDATES) {
    for (let i = 0; i < n; i++)
      for (let j = i + 1; j < n; j++)
        for (let k = j + 1; k < n; k++)
          for (let l = k + 1; l < n; l++) {
            const [a, b, c, d] = [avail[i], avail[j], avail[k], avail[l]];
            add([a, b], [c, d]);
            add([a, c], [b, d]);
            add([a, d], [b, c]);
          }
  } else {
    // Huge list: sample random four-player sets and random team splits. The
    // variety-aware selection below makes sure we explore the space instead
    // of repeating the same faces.
    const attempts = MAX_CANDIDATES * 3;
    for (let x = 0; x < attempts && out.size < MAX_CANDIDATES; x++) {
      const idx = new Set<number>();
      while (idx.size < 4) idx.add(Math.floor(rng() * n));
      const [i, j, k, l] = [...idx];
      const four = [avail[i], avail[j], avail[k], avail[l]];
      const swap = Math.floor(rng() * 3);
      const t1: [string, string] = [four[0], four[1]];
      const t2: [string, string] = [four[2], four[3]];
      if (swap === 1) {
        t1[1] = four[2];
        t2[0] = four[1];
      } else if (swap === 2) {
        t1[1] = four[3];
        t2[1] = four[1];
        t2[0] = four[2];
      }
      add(t1, t2);
    }
  }
  return [...out.values()];
}

function scoreCandidate(view: MatchupView): { score: number; kind: SuggestionKind } {
  let total = 0;
  let bestVal = -1;
  let kind: SuggestionKind = "competitive";
  for (const f of FACTORS) {
    const v = f.score(view);
    if (v <= 0) continue;
    const weighted = v * f.weight;
    total += weighted;
    if (weighted > bestVal) {
      bestVal = weighted;
      kind = f.kind;
    }
  }
  return { score: total, kind };
}

// ---------------------------------------------------------------- selection

const KIND_TAG_PREFERENCE: Record<SuggestionKind, ReasonTag[]> = {
  competitive: ["balance", "stats", "form"],
  novel: ["novelty", "history"],
  unusual: ["novelty", "chemistry", "stats"],
  ranking: ["ranking", "stakes", "balance"],
  rivalry: ["rivalry", "history", "form"],
  streak: ["streak", "form", "stats"],
  chemistry: ["chemistry", "history"],
  fun: ["activity", "stats", "general"],
};

function pickBatch(
  cands: Candidate[],
  count: number,
  rng: () => number,
  avoid: Set<string>,
): Candidate[] {
  const chosen: Candidate[] = [];
  const usedKeys = new Set(avoid);
  const usedQuads = new Set<string>();
  const playerUse = new Map<string, number>();
  const kindUse = new Map<SuggestionKind, number>();

  while (chosen.length < count) {
    const pool = cands.filter((c) => !usedKeys.has(c.key) && !usedQuads.has(c.quad));
    if (pool.length === 0) break;

    const adjusted = pool.map((c) => {
      let s = c.score;
      for (const id of [c.t1[0], c.t1[1], c.t2[0], c.t2[1]]) s -= 0.35 * (playerUse.get(id) ?? 0);
      s -= 0.22 * (kindUse.get(c.kind) ?? 0);
      // Small jitter keeps refreshes unpredictable without losing quality.
      s += (rng() * 0.24 - 0.12) * Math.max(1, c.score);
      return { c, s };
    });
    adjusted.sort((x, y) => y.s - x.s);

    // Weighted pick among the top few — variety with a quality bias.
    const top = adjusted.slice(0, Math.min(5, adjusted.length));
    const min = top[top.length - 1].s;
    let sum = 0;
    for (const t of top) sum += Math.max(0.02, t.s - min + 0.05);
    let roll = rng() * sum;
    let picked = top[0].c;
    for (const t of top) {
      roll -= Math.max(0.02, t.s - min + 0.05);
      if (roll <= 0) {
        picked = t.c;
        break;
      }
    }

    chosen.push(picked);
    usedKeys.add(picked.key);
    usedQuads.add(picked.quad);
    for (const id of [picked.t1[0], picked.t1[1], picked.t2[0], picked.t2[1]])
      playerUse.set(id, (playerUse.get(id) ?? 0) + 1);
    kindUse.set(picked.kind, (kindUse.get(picked.kind) ?? 0) + 1);
  }
  return chosen;
}

// ---------------------------------------------------------------- public API

/**
 * Message shown when fewer than four players are available.
 * `count` = number of currently available players (0..3).
 */
export function insufficientMessage(count: number): string {
  if (count >= REQUIRED_PLAYERS) return "";
  if (count === 0) return "ما في لاعبين متواجدين — اختر اللاعبين حتى نقدر نقترح مباريات.";
  const need = REQUIRED_PLAYERS - count;
  const words = ["", "لاعب واحد", "لاعبين اثنين", "ثلاثة لاعبين"];
  return `الاقتراح يحتاج 4 لاعبين متواجدين — ينقصك ${words[need]}.`;
}

/**
 * Generate up to `count` suggested matches from the available players.
 * Pure: never mutates its inputs, never touches the database, never creates
 * match records. Returns [] when fewer than four players are available.
 */
export function generateSuggestions(input: SuggestInput, opts: SuggestOptions = {}): Suggestion[] {
  const rng = opts.rng ?? Math.random;
  const count = Math.max(1, opts.count ?? 3);

  const registered = new Set(input.players.map((p) => p.id));
  const avail = [...new Set(input.available)].filter((id) => registered.has(id));
  if (avail.length < REQUIRED_PLAYERS) return [];

  const now = opts.now ?? Date.now();
  const ctx = buildSuggestContext(input, now);

  const cands: Candidate[] = [];
  for (const { t1, t2 } of enumerateCandidates(avail, rng)) {
    const view = matchupView(input, ctx, t1, t2);
    const { score, kind } = scoreCandidate(view);
    cands.push({ key: matchupKey(t1, t2), quad: quadKey(t1, t2), t1, t2, view, score, kind });
  }

  const picked = pickBatch(cands, count, rng, new Set(opts.avoid ?? []));

  // Anti-repetition: track every reason/joke template used in THIS batch and
  // merge in the caller's "recently used" lists.
  const usedReasons = new Set(opts.recentJokes ?? []);
  const usedJokes = new Set(opts.recentJokes ?? []);

  const out: Suggestion[] = [];
  for (const c of picked) {
    const reasons = pickReasons(c.view, rng, {
      prefer: KIND_TAG_PREFERENCE[c.kind],
      avoid: usedReasons,
    });
    const joke = pickHumor(c.view, rng, {
      avoid: usedJokes,
      chance: opts.humorChance ?? 0.55,
    });
    usedReasons.add(reasons.main.id);
    if (reasons.secondary) usedReasons.add(reasons.secondary.id);
    if (joke) usedJokes.add(joke.id);
    out.push({
      key: c.key,
      t1: c.t1,
      t2: c.t2,
      kind: c.kind,
      score: Number(c.score.toFixed(3)),
      reason: reasons.main.text,
      reasonId: reasons.main.id,
      secondary: reasons.secondary?.text ?? null,
      secondaryId: reasons.secondary?.id ?? null,
      humor: joke?.text ?? null,
      humorId: joke?.id ?? null,
    });
  }
  return out;
}
