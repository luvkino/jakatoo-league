// ============================================================================
// LIGHT RANDOM HUMOR & BANTER (المباريات المقترحة 🎯)
//
// Extensible registry of playful one-liners. Every template is gated on the
// REAL match context: the builder returns `null` unless its situation actually
// exists in the data (a first-vs-last joke only builds when the leader and the
// last place are genuinely in the match), so humor can never contradict the
// real statistics. Multiple templates share the same situation so the same
// scene can be commented on in different ways; `pickHumor` avoids recently
// used templates and is not forced to return a joke at all.
//
// Separate from `suggestReasons.ts` on purpose: jokes and serious reasons grow
// independently. Keep the tone playful and slightly sarcastic — never
// insulting or offensive, never punching at real people.
// ============================================================================

import type { MatchupView, PlayerView } from "./suggest";

export interface HumorTemplate {
  id: string;
  /** Relative pick weight (rare lines can stay rare). */
  weight: number;
  /** Return the joke when the data supports it, otherwise null. */
  build: (m: MatchupView) => string | null;
}

export interface HumorChoice {
  id: string;
  text: string;
}

// ---------------------------------------------------------------- local utils

const inMatch = (m: MatchupView, id: string | null | undefined) =>
  !!id && m.all.some((p) => p.id === id);

const sameTeam = (m: MatchupView, aId: string, bId: string) => {
  const inT1 = (x: string) => m.t1[0].id === x || m.t1[1].id === x;
  return (inT1(aId) && inT1(bId)) || (!inT1(aId) && !inT1(bId));
};

function crossLinks(m: MatchupView) {
  const out: { a: PlayerView; b: PlayerView; h: ReturnType<MatchupView["h2h"]> }[] = [];
  for (const a of m.t1)
    for (const b of m.t2) out.push({ a, b, h: m.h2h(a.id, b.id) });
  return out;
}

const leaderVsLast = (m: MatchupView) =>
  inMatch(m, m.leader?.id) && inMatch(m, m.last?.id) && !sameTeam(m, m.leader!.id, m.last!.id);

const leaderWithLast = (m: MatchupView) =>
  inMatch(m, m.leader?.id) && inMatch(m, m.last?.id) && sameTeam(m, m.leader!.id, m.last!.id);

const anyIdle = (m: MatchupView, minDays = 21) =>
  m.all.some((p) => {
    const d = m.idleDays(p.id);
    return d !== null && d >= minDays;
  });

const anyHot = (m: MatchupView, min: number) => m.all.find((p) => p.stat.curWin >= min);

const anyCold = (m: MatchupView, min: number) => m.all.find((p) => p.stat.curLose >= min);

const neverMet = (m: MatchupView) => crossLinks(m).some((l) => !l.h || l.h.games === 0);

// ---------------------------------------------------------------- templates
//
// Add new categories and templates by appending entries — the picker picks
// them up automatically. Each gate must describe a situation that REALLY
// holds in `m`, otherwise the joke must not build.

export const HUMOR_TEMPLATES: HumorTemplate[] = [
  // ---- first place vs last place (only when both are truly in the match) --
  {
    id: "fl_1",
    weight: 2,
    build: (m) => (leaderVsLast(m) ? "الأخير يحاول ينجو بنفسه مع الأول." : null),
  },
  {
    id: "fl_2",
    weight: 2,
    build: (m) =>
      leaderVsLast(m)
        ? "مواجهة بين شخص يحاول يهرب من القاع وشخص يحاول ما ينزل له."
        : null,
  },
  {
    id: "fl_3",
    weight: 1.5,
    build: (m) => (leaderVsLast(m) ? "الأول يطالع تحت، والآخر يطالع فوق — منظور ممتع." : null),
  },
  {
    id: "fl_4",
    weight: 1.5,
    build: (m) => (leaderVsLast(m) ? "الفارق بينهم يُقاس بالسنوات الضوئية… في النقاط." : null),
  },
  {
    id: "fl_5",
    weight: 1.5,
    build: (m) => (leaderVsLast(m) ? "هنا يلتقي صاحب السقف وصاحب القبو — ودي صراحة." : null),
  },
  {
    id: "fl_6",
    weight: 1.5,
    build: (m) =>
      leaderVsLast(m)
        ? "الترتيب يقول إن المباراة ظالمة… والطاولة تقول شوف بنفسك."
        : null,
  },

  // ---- first and last as PARTNERS (support group session) ----------------
  {
    id: "fl_partner_1",
    weight: 1.5,
    build: (m) =>
      leaderWithLast(m) ? "الأول والآخر في فريق واحد — الدعم النفسي رسمي اليوم." : null,
  },
  {
    id: "fl_partner_2",
    weight: 1.5,
    build: (m) => (leaderWithLast(m) ? "شراكة من القمة إلى القاع مباشرة — تضامن لطيف." : null),
  },

  // ---- leader under pressure ---------------------------------------------
  {
    id: "ldr_1",
    weight: 1.2,
    build: (m) => (inMatch(m, m.leader?.id) ? "الصدارة صارت تحتاج حراسة شخصية." : null),
  },
  {
    id: "ldr_2",
    weight: 1.2,
    build: (m) => (inMatch(m, m.leader?.id) ? "الكل يبي يصيد الكبير — حظاً موفقاً." : null),
  },
  {
    id: "ldr_3",
    weight: 1.2,
    build: (m) => (inMatch(m, m.leader?.id) ? "لما تكون الأول، كل مباراة تشبه النهائي." : null),
  },
  {
    id: "ldr_4",
    weight: 1.2,
    build: (m) => (inMatch(m, m.leader?.id) ? "الزعيم وسط الطاولة، والبقية يوزّعون الأدوار." : null),
  },

  // ---- last place trying to escape ---------------------------------------
  {
    id: "lst_1",
    weight: 1.2,
    build: (m) => (inMatch(m, m.last?.id) ? "الفرصة ذهب… عفواً، الفرصة هنا." : null),
  },
  {
    id: "lst_2",
    weight: 1.2,
    build: (m) => (inMatch(m, m.last?.id) ? "القاع ما نهاية لو في طريق صعود — واليوم فيه." : null),
  },
  {
    id: "lst_3",
    weight: 1.2,
    build: (m) => (inMatch(m, m.last?.id) ? "كل الأنظار على محاولته للهروب — نتمنى له التوفيق." : null),
  },

  // ---- hot winning streaks ------------------------------------------------
  {
    id: "hot_1",
    weight: 1.5,
    build: (m) => (anyHot(m, 3) ? "واضح أنهم نسوا أن فيه لاعبين غيرهم في الدوري." : null),
  },
  {
    id: "hot_2",
    weight: 1.5,
    build: (m) => (anyHot(m, 3) ? "نحتاج نختبر هل السلسلة حظ أو مهارة." : null),
  },
  {
    id: "hot_3",
    weight: 1.2,
    build: (m) => (anyHot(m, 3) ? "السلسلة مستمرة… لأسباب غير مفهومة حتى الآن." : null),
  },
  {
    id: "hot_4",
    weight: 1.2,
    build: (m) => (anyHot(m, 3) ? "من يوقف القطار؟ الطاولة تنتظر بطلاً." : null),
  },
  {
    id: "hot_two_1",
    weight: 1.4,
    build: (m) => {
      const hotT1 = m.t1.some((p) => p.stat.curWin >= 2);
      const hotT2 = m.t2.some((p) => p.stat.curWin >= 2);
      return hotT1 && hotT2
        ? "اثنين على سلسلة انتصارات — أحد السلسلتين لازم تنكسر اليوم."
        : null;
    },
  },
  {
    id: "hot_two_2",
    weight: 1.4,
    build: (m) => {
      const hotT1 = m.t1.some((p) => p.stat.curWin >= 2);
      const hotT2 = m.t2.some((p) => p.stat.curWin >= 2);
      return hotT1 && hotT2 ? "مباراة السلاسل: الشرارة الأولى." : null;
    },
  },

  // ---- losing streaks -----------------------------------------------------
  {
    id: "cold_1",
    weight: 1.5,
    build: (m) =>
      anyCold(m, 2) ? "هذه فرصته لإثبات أن الماضي كان مجرد سوء تفاهم." : null,
  },
  {
    id: "cold_2",
    weight: 1.2,
    build: (m) => (anyCold(m, 2) ? "الخسائر الماضية كانت بروفة… نتمنى." : null),
  },
  {
    id: "cold_3",
    weight: 1.2,
    build: (m) => (anyCold(m, 2) ? "يبحث عن زر إعادة التشغيل — لعله اليوم." : null),
  },
  {
    id: "cold_4",
    weight: 1.2,
    build: (m) => (anyCold(m, 2) ? "سجله الأخير يطلب إجازة، وهو يرفض." : null),
  },

  // ---- first-ever meetings -------------------------------------------------
  {
    id: "new_1",
    weight: 1.5,
    build: (m) => (neverMet(m) ? "أول لقاء رسمي، ننتظر نشوف الكارثة." : null),
  },
  {
    id: "new_2",
    weight: 1.2,
    build: (m) => (neverMet(m) ? "ما قد اجتمعوا — التوقعات مفتوحة والذنوب مشتركة." : null),
  },
  {
    id: "new_3",
    weight: 1.2,
    build: (m) => (neverMet(m) ? "لقاء بدون سوابق — حتى الأعذار جديدة." : null),
  },
  {
    id: "new_4",
    weight: 1.2,
    build: (m) => (neverMet(m) ? "أول مرة يتقابلون، والإثارة في الصندوق." : null),
  },

  // ---- returning after a long break ---------------------------------------
  {
    id: "idle_1",
    weight: 1.5,
    build: (m) => (anyIdle(m) ? "رجع من الاعتزال المؤقت." : null),
  },
  {
    id: "idle_2",
    weight: 1.2,
    build: (m) => (anyIdle(m) ? "غائب فترة طويلة — أكيد نسي أن اللعب صار أصعب." : null),
  },
  {
    id: "idle_3",
    weight: 1.2,
    build: (m) => (anyIdle(m) ? "عودته المنتظرة… في مباراة مشبوهة الصدف." : null),
  },

  // ---- neck-and-neck points -----------------------------------------------
  {
    id: "pts_1",
    weight: 1.5,
    build: (m) => {
      const min = Math.min(...crossLinks(m).map((l) => Math.abs(l.a.stat.points - l.b.stat.points)));
      return min <= 1 ? "مباراة بست نقاط معنوية، وكل واحد يبي يسبق الثاني." : null;
    },
  },
  {
    id: "pts_2",
    weight: 1.2,
    build: (m) => {
      const min = Math.min(...crossLinks(m).map((l) => Math.abs(l.a.stat.points - l.b.stat.points)));
      return min <= 1 ? "الفارق بينهم بالسنتي — والحماس بالريال." : null;
    },
  },
  {
    id: "pts_3",
    weight: 1.2,
    build: (m) => {
      const min = Math.min(...crossLinks(m).map((l) => Math.abs(l.a.stat.points - l.b.stat.points)));
      return min <= 1 ? "تعادل مزعج على الورق — ممتع على الطاولة." : null;
    },
  },

  // ---- old rivalries -------------------------------------------------------
  {
    id: "riv_1",
    weight: 1.5,
    build: (m) =>
      crossLinks(m).some((l) => (l.h?.games ?? 0) >= 5) ? "الخلاف قديم، والجاكارو ما نسي." : null,
  },
  {
    id: "riv_2",
    weight: 1.2,
    build: (m) =>
      crossLinks(m).some((l) => (l.h?.games ?? 0) >= 5)
        ? "لقاء جديد في مسلسل طويل — الحلقة اليوم."
        : null,
  },
  {
    id: "riv_3",
    weight: 1.2,
    build: (m) =>
      crossLinks(m).some((l) => (l.h?.games ?? 0) >= 5)
        ? "سجلهم مع بعض أطول من بعض المسلسلات."
        : null,
  },

  // ---- brand-new team compositions ----------------------------------------
  {
    id: "team_1",
    weight: 1.4,
    build: (m) => (!m.pairT1 && !m.pairT2 ? "فريقين جدد… الله يستر على الشراكات." : null),
  },
  {
    id: "team_2",
    weight: 1.2,
    build: (m) => (!m.pairT1 && !m.pairT2 ? "الكيمياء غير مضمونة — وهذا ممتع لنا." : null),
  },
  {
    id: "team_3",
    weight: 1.2,
    build: (m) =>
      !m.pairT1 && !m.pairT2 ? "تجارب شراكات جديدة، والأخطاء مسموحة اليوم." : null,
  },

  // ---- veteran vs newbie ---------------------------------------------------
  {
    id: "vn_1",
    weight: 1.3,
    build: (m) => {
      const vet = m.all.some((p) => p.stat.games >= 8);
      const newbie = m.all.some((p) => p.stat.games <= 1);
      return vet && newbie ? "الخبرة ضد البراءة — توقعات مفتوحة." : null;
    },
  },
  {
    id: "vn_2",
    weight: 1.3,
    build: (m) => {
      const vet = m.all.some((p) => p.stat.games >= 8);
      const newbie = m.all.some((p) => p.stat.games <= 1);
      return vet && newbie ? "واحد عدّ المباريات والثاني يعدّ البطاقات." : null;
    },
  },

  // ---- big ranking gaps ----------------------------------------------------
  {
    id: "gap_1",
    weight: 1.2,
    build: (m) => {
      const ranks = m.all.map((p) => p.rank).filter((r) => r > 0);
      const gap = ranks.length >= 2 ? Math.max(...ranks) - Math.min(...ranks) : 0;
      return gap >= 6 ? "الفارق في الترتيب كبير، والطاولة لا تعرف الترتيب." : null;
    },
  },
  {
    id: "gap_2",
    weight: 1.2,
    build: (m) => {
      const ranks = m.all.map((p) => p.rank).filter((r) => r > 0);
      const gap = ranks.length >= 2 ? Math.max(...ranks) - Math.min(...ranks) : 0;
      return gap >= 6 ? "على الورق واضح… والورق ينضرب أحياناً." : null;
    },
  },

  // ---- perfectly balanced teams -------------------------------------------
  {
    id: "bal_1",
    weight: 1.2,
    build: (m) => {
      const pts1 = m.t1[0].stat.points + m.t1[1].stat.points;
      const pts2 = m.t2[0].stat.points + m.t2[1].stat.points;
      return Math.abs(pts1 - pts2) <= 2 ? "الجدول يقول تعادل، ونشوف وش تقول الأوراق." : null;
    },
  },
  {
    id: "bal_2",
    weight: 1.2,
    build: (m) => {
      const pts1 = m.t1[0].stat.points + m.t1[1].stat.points;
      const pts2 = m.t2[0].stat.points + m.t2[1].stat.points;
      return Math.abs(pts1 - pts2) <= 2 ? "مواجهتهم تذكّر بمباريات فاصلة — بالضبط." : null;
    },
  },

  // ---- odd-couple teams ----------------------------------------------------
  {
    id: "odd_1",
    weight: 1.2,
    build: (m) => {
      const odd = (x: PlayerView, y: PlayerView) => {
        const ranks = [x.rank, y.rank].filter((r) => r > 0);
        return (ranks.length === 2 && Math.abs(ranks[0] - ranks[1]) >= 6) || Math.abs(x.stat.points - y.stat.points) >= 9;
      };
      return odd(m.t1[0], m.t1[1]) || odd(m.t2[0], m.t2[1])
        ? "تشكيلة غير متوقعة — حتى اللاعبين مستغربين."
        : null;
    },
  },
  {
    id: "odd_2",
    weight: 1.2,
    build: (m) => {
      const odd = (x: PlayerView, y: PlayerView) => {
        const ranks = [x.rank, y.rank].filter((r) => r > 0);
        return (ranks.length === 2 && Math.abs(ranks[0] - ranks[1]) >= 6) || Math.abs(x.stat.points - y.stat.points) >= 9;
      };
      return odd(m.t1[0], m.t1[1]) || odd(m.t2[0], m.t2[1]) ? "أزواج غريبة — بالضبط اللي نبيه." : null;
    },
  },

  // ---- general light filler (always applicable, kept low-weight) -----------
  {
    id: "gen_1",
    weight: 0.4,
    build: () => "كل الاحتمالات واردة… إلا أن يفوز الجميع.",
  },
  {
    id: "gen_2",
    weight: 0.4,
    build: () => "طاولة واحدة، أربعة طموحات، وسبب واحد: الجاكارو.",
  },
  {
    id: "gen_3",
    weight: 0.4,
    build: () => "توصية اليوم مدعومة بالأرقام… ورشة فوضى خفيفة.",
  },
  {
    id: "gen_4",
    weight: 0.4,
    build: () => "المؤشرات تقول ممتع — والمؤشرات نادراً تكذب.",
  },
  {
    id: "gen_5",
    weight: 0.4,
    build: () => "نصيحة المنصة: استمتعوا، والجدول يتحدث لاحقاً.",
  },
  {
    id: "gen_6",
    weight: 0.4,
    build: () => "اليوم مو يوم أرقام… أو يمكن هو.",
  },
];

export const HUMOR_MAP = new Map(HUMOR_TEMPLATES.map((t) => [t.id, t]));

// ---------------------------------------------------------------- picker

export interface HumorPickOptions {
  /** Template ids shown recently — skipped to avoid repeating the same joke. */
  avoid?: Iterable<string>;
  /** Probability of returning a joke at all (default 0.55 — never forced). */
  chance?: number;
}

/**
 * Pick one context-appropriate joke, or null when (a) the dice say "keep it
 * serious" or (b) no template's situation applies. Templates are weighted and
 * recently used ids are skipped.
 */
export function pickHumor(
  m: MatchupView,
  rng: () => number,
  opts: HumorPickOptions = {},
): HumorChoice | null {
  const chance = opts.chance ?? 0.55;
  if (rng() >= chance) return null;
  const avoid = new Set(opts.avoid ?? []);
  const applicable = HUMOR_TEMPLATES.filter((t) => !avoid.has(t.id) && t.build(m) !== null);
  if (applicable.length === 0) return null;

  let total = 0;
  for (const t of applicable) total += t.weight;
  let roll = rng() * total;
  for (const t of applicable) {
    roll -= t.weight;
    if (roll <= 0) {
      return { id: t.id, text: t.build(m)! };
    }
  }
  const last = applicable[applicable.length - 1];
  return { id: last.id, text: last.build(m)! };
}
