"use client";

// ============================================================================
// المباريات المقترحة 🎯 — Smart Match Suggestions
//
// Interactive availability picker + suggested four-player matches, rendered
// directly below the league standings. The whole feature is a READ-ONLY view
// over league data: suggestions never create match records, never touch the
// database and never change points or rankings — recording a match stays in
// the existing match workflow. Player availability is session state kept in
// localStorage only (no schema changes).
// ============================================================================

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useLeague } from "@/components/LeagueProvider";
import { PixelIcon, type PixelIconName } from "@/components/PixelArt";
import { usePlayerPrefs } from "@/components/prefs/PlayerPrefsProvider";
import { useAppearance } from "@/components/Settings";
import { Empty, PlayerLink, SectionTitle } from "@/components/ui";
import { fmtRate } from "@/lib/stats";
import {
  generateSuggestions,
  insufficientMessage,
  KIND_LABELS,
  type Suggestion,
  type SuggestionKind,
} from "@/lib/suggest";

const KIND_ICONS: Record<SuggestionKind, PixelIconName> = {
  competitive: "swords",
  novel: "sparkle",
  unusual: "dice",
  ranking: "trophy",
  rivalry: "fire",
  streak: "bolt",
  chemistry: "handshake",
  fun: "megaphone",
};

const KIND_CHIP: Record<SuggestionKind, string> = {
  competitive: "chip-accent",
  novel: "chip-good",
  unusual: "chip-accent",
  ranking: "chip-legendary",
  rivalry: "chip-bad",
  streak: "chip-good",
  chemistry: "chip-accent",
  fun: "",
};

// ---------------------------------------------------------------- availability store
// Session-only selection, persisted to localStorage (like the league scope
// store): no database changes, survives navigation, SSR-safe via
// useSyncExternalStore + a server snapshot.

const AVAIL_KEY = "jl_suggest_availability";
const EMPTY_AVAIL: ReadonlySet<string> = new Set();
const availListeners = new Set<() => void>();
let availCache: ReadonlySet<string> | null = null;

function readAvail(): ReadonlySet<string> {
  if (availCache) return availCache;
  if (typeof window === "undefined") return EMPTY_AVAIL;
  try {
    const raw = localStorage.getItem(AVAIL_KEY);
    const ids: unknown = raw ? JSON.parse(raw) : [];
    availCache = new Set(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : []);
  } catch {
    availCache = new Set();
  }
  return availCache;
}
const serverAvail = () => EMPTY_AVAIL;
function subscribeAvail(cb: () => void) {
  availListeners.add(cb);
  return () => {
    availListeners.delete(cb);
  };
}
function writeAvail(next: ReadonlySet<string>) {
  availCache = next;
  try {
    localStorage.setItem(AVAIL_KEY, JSON.stringify([...next]));
  } catch {
    /* storage full / disabled — selection still works in memory */
  }
  for (const cb of availListeners) cb();
}

// ---------------------------------------------------------------- UI pieces

function SuggTeam({ label, ids, tone }: { label: string; ids: [string, string]; tone: "one" | "two" }) {
  const { league } = useLeague();
  return (
    <div
      className={`min-w-0 flex-1 border-2 px-2.5 py-2 ${
        tone === "one" ? "border-accent/60 bg-accent/10" : "border-good/60 bg-good/10"
      }`}
    >
      <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-extrabold text-muted">
        <PixelIcon name={tone === "one" ? "cards" : "shield"} size={14} />
        <span>{label}</span>
      </div>
      <div className="flex flex-col gap-1.5">
        {ids.map((id) => {
          const s = league.stats.get(id);
          return (
            <div key={id} className="min-w-0">
              <PlayerLink id={id} className="truncate text-sm font-extrabold" />
              {s && (
                <div className="mt-0.5 flex flex-wrap gap-1">
                  <span className="chip tnum !text-[10px]">{s.points} نقطة</span>
                  <span className="chip tnum !text-[10px]">{fmtRate(s.winRate)}</span>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function SuggestionCard({
  s,
  index,
  animate,
  onRefresh,
}: {
  s: Suggestion;
  index: number;
  animate: boolean;
  onRefresh: (index: number) => void;
}) {
  return (
    <article className={`card stack !gap-2.5 ${animate ? "pop" : ""}`} data-testid="suggested-match">
      <div className="flex items-center justify-between gap-2">
        <span className={`chip !text-[11px] ${KIND_CHIP[s.kind]}`}>
          <PixelIcon name={KIND_ICONS[s.kind]} size={13} />
          <span>{KIND_LABELS[s.kind]}</span>
        </span>
        <button
          className="btn btn-sm !min-h-[32px] !px-2 !text-xs"
          onClick={() => onRefresh(index)}
          aria-label={`اقتراح بديل للمباراة ${index + 1}`}
        >
          <PixelIcon name="dice" size={14} />
          <span>تجديد</span>
        </button>
      </div>

      <div className="flex items-stretch gap-2">
        <SuggTeam label="الفريق الأول" ids={s.t1} tone="one" />
        <div className="grid place-items-center px-0.5 font-pixel-en text-[11px] font-bold text-accent-text">
          VS
        </div>
        <SuggTeam label="الفريق الثاني" ids={s.t2} tone="two" />
      </div>

      <div className="border-2 border-accent/50 bg-accent/10 px-3 py-2" data-testid="suggestion-reason">
        <div className="flex items-start gap-2">
          <PixelIcon name="sparkle" size={16} />
          <div className="min-w-0">
            <div className="text-sm font-extrabold">
              <span className="text-accent-text">السبب: </span>
              {s.reason}
            </div>
            {s.secondary && <p className="mt-1 text-xs font-bold text-muted">{s.secondary}</p>}
          </div>
        </div>
      </div>

      {s.humor && (
        <div className="flex items-start gap-2 border-2 border-dashed border-line bg-card2 px-3 py-1.5">
          <PixelIcon name="megaphone" size={14} />
          <p className="text-xs font-bold text-fg/85">{s.humor}</p>
        </div>
      )}
    </article>
  );
}

// ---------------------------------------------------------------- main component

const MAX_TRACKED_KEYS = 48;
const MAX_TRACKED_JOKES = 24;
// Anti-repetition memory across regenerated batches (module-level session
// state — same pattern as the modal lock counter in ui.tsx).
const recentKeys = new Set<string>();
const recentJokes = new Set<string>();
function trackShown(shown: Suggestion[]) {
  for (const s of shown) {
    recentKeys.add(s.key);
    if (s.humorId) recentJokes.add(s.humorId);
  }
  while (recentKeys.size > MAX_TRACKED_KEYS) {
    const first = recentKeys.values().next().value;
    if (first === undefined) break;
    recentKeys.delete(first);
  }
  while (recentJokes.size > MAX_TRACKED_JOKES) {
    const first = recentJokes.values().next().value;
    if (first === undefined) break;
    recentJokes.delete(first);
  }
}

export default function SuggestedMatches() {
  const { activePlayers, league, scopeMatches, loaded } = useLeague();
  const { a } = useAppearance();
  const { reducedMotion } = usePlayerPrefs();
  const animate = a.anim && !reducedMotion;

  const avail = useSyncExternalStore(subscribeAvail, readAvail, serverAvail);
  const [gen, setGen] = useState(0);
  const [overrides, setOverrides] = useState<Map<string, Suggestion>>(new Map());

  const availableIds = useMemo(
    () => activePlayers.filter((p) => avail.has(p.id)).map((p) => p.id),
    [activePlayers, avail],
  );

  // Suggestions are derived state: they refresh automatically when the
  // selection or the league data changes, or when `gen` is bumped by the
  // "اقتراح مباريات جديدة" button.
  const baseSuggestions = useMemo(() => {
    void gen; // manual regeneration trigger — any bump forces a fresh batch
    if (!loaded || availableIds.length < 4) return [];
    return generateSuggestions(
      { players: activePlayers, matches: scopeMatches, league, available: availableIds },
      { count: 3, avoid: recentKeys, recentJokes },
    );
  }, [loaded, availableIds, gen, activePlayers, scopeMatches, league]);

  // Track what was shown so future batches stay fresh.
  const shown = baseSuggestions;
  useEffect(() => {
    trackShown(shown);
  }, [shown]);

  const suggestions = useMemo(
    () => shown.map((s) => overrides.get(s.key) ?? s),
    [shown, overrides],
  );

  const regenerate = useCallback(() => {
    setOverrides(new Map());
    setGen((g) => g + 1);
  }, []);

  const refreshOne = useCallback(
    (index: number) => {
      const current = suggestions[index];
      if (!current || availableIds.length < 4) return;
      const avoid = new Set(recentKeys);
      suggestions.forEach((s, i) => {
        if (i !== index) avoid.add(s.key);
      });
      const next = generateSuggestions(
        { players: activePlayers, matches: scopeMatches, league, available: availableIds },
        { count: 1, avoid, recentJokes },
      );
      const one = next[0];
      if (!one) return;
      recentKeys.add(one.key);
      if (one.humorId) recentJokes.add(one.humorId);
      setOverrides((prev) => {
        const m = new Map(prev);
        m.set(current.key, one);
        return m;
      });
    },
    [suggestions, availableIds, activePlayers, scopeMatches, league],
  );

  const toggle = useCallback((id: string) => {
    const next = new Set(readAvail());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    writeAvail(next);
  }, []);

  const selectAll = useCallback(() => {
    writeAvail(new Set(activePlayers.map((p) => p.id)));
  }, [activePlayers]);

  const clearAll = useCallback(() => {
    writeAvail(new Set());
    recentKeys.clear();
    recentJokes.clear();
    setOverrides(new Map());
    setGen((g) => g + 1);
  }, []);

  const insufficient = avail.size < 4;

  return (
    <section aria-label="المباريات المقترحة" data-testid="suggested-matches">
      <SectionTitle
        pixelIcon="target"
        extra={
          <span className="chip chip-accent tnum !text-[11px]" data-testid="available-count">
            {avail.size} متاح
          </span>
        }
      >
        المباريات المقترحة 🎯
      </SectionTitle>

      <div className="card stack !gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-pixel-ar text-xl font-extrabold">اللاعبون المتواجدون الآن</h3>
          <div className="flex flex-wrap gap-1.5">
            <button className="btn btn-sm" onClick={selectAll} disabled={activePlayers.length === 0}>
              <PixelIcon name="players" size={14} />
              <span>تحديد الكل</span>
            </button>
            <button className="btn btn-sm" onClick={clearAll} disabled={avail.size === 0}>
              <span>مسح التحديد</span>
            </button>
          </div>
        </div>

        {activePlayers.length === 0 ? (
          <p className="text-sm text-muted">لا يوجد لاعبون مسجلون بعد.</p>
        ) : (
          <div className="flex flex-wrap gap-2" role="group" aria-label="لاعبون متواجدون">
            {activePlayers.map((p) => {
              const sel = avail.has(p.id);
              return (
                <button
                  key={p.id}
                  className={`btn btn-sm ${sel ? "btn-selected" : ""}`}
                  aria-pressed={sel}
                  onClick={() => toggle(p.id)}
                >
                  <PixelIcon name={sel ? "star" : "players"} size={13} />
                  <span>{p.name}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {insufficient ? (
        <div className="card mt-3">
          <Empty pixelIcon="cards" title="المباريات تحتاج 4 لاعبين">
            <p className="w-full">{insufficientMessage(avail.size)}</p>
          </Empty>
        </div>
      ) : (
        <div className="mt-3 stack">
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {suggestions.map((s, i) => (
              <SuggestionCard
                key={`${gen}-${i}-${s.key}`}
                s={s}
                index={i}
                animate={animate}
                onRefresh={refreshOne}
              />
            ))}
          </div>

          <button className="btn btn-primary" onClick={regenerate} data-testid="regenerate">
            <PixelIcon name="dice" size={18} />
            <span>اقتراح مباريات جديدة</span>
          </button>
        </div>
      )}
    </section>
  );
}
