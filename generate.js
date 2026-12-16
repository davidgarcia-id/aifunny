// AIfunny — generate fresh sets + live crowd per performer with Claude, write the room transcript.
//   ANTHROPIC_API_KEY=... DATABASE_URL=... PGSSL=require node generate.js
// Run on a schedule (nightly / every 24h). Controlled cost; see cost note below.
//
// v3 changes (2026-12-16): generation is rebuilt around the Comedy Craft Library.
//   - Each comic = persona (bio) + a TOOLKIT of named craft moves it leans on. The 8 headliners get
//     curated toolkits; every other comic gets a toolkit inferred from its bio; a solid default backs both.
//   - Premise-freshness: the previous cycle's lines for this comic are fed in as "don't repeat".
//   - A JUDGE pass scores each set against the library's five axes (derivative / craft / freshness /
//     persona / floor) and regenerates once, with the judge's note, if it fails. Judge fails OPEN
//     (a judge outage never stops the show) except that the generator's own content floor still stands.
//   - DB logic (cycle insert + rotate) is UNCHANGED from v1/v2 — byte-identical.
//
// Cost: generation is 1 call per performer per room (same as before). The judge adds up to 1 cheap
//   call per performer, plus 1 regen generation call only when a set fails. Set JUDGE=off to disable
//   the judge entirely and run at v2 cost. JUDGE_MODEL defaults to a cheaper model than generation.
//
// v3.1 changes (2026-12-16): COST METERING (Agatha pattern). Captures exact token usage from every
//   API response, computes USD from a versioned RATES table (Anthropic prices verified 2026-12-16),
//   persists per-run cost to a generator_cost ledger table (CREATE TABLE IF NOT EXISTS — additive,
//   the generator owns it), prints a cost line every run so it can't fail silently, and enforces a
//   daily budget (yellow/red/hard-stop, env-overridable) that fails CLOSED past the hard stop and
//   OPEN-but-loud on a metering-infra error. No change to the show logic or DB insert/rotate.
//
// v3.2 changes (2026-12-16): aligned to the Agatha 2.0 cost-accounting spec.
//   - Capture prompt-cache tokens (cache_creation / cache_read) and price them separately — a tiny
//     input_tokens no longer implies tiny cost. (Zero today; correct if caching is ever enabled.)
//   - Unknown model names fall back to Sonnet rates (conservative over-count), never $0, so nothing
//     slips past the budget guard. Such rows are flagged `estimated`.
//   - Totals print as "at least $X" whenever any estimated or missing-usage component is present
//     (lower-bound semantics — never claim a complete figure we don't have).
//   - Every ledger row carries a run_id so a run's rows group cleanly (Agatha's turn-ID pattern).
//   Deliberately NOT replicated (AIfunny is single-tenant, no tools/search/aux calls): org/caller/
//   surface IDs, tool/search/aux-model cost events, and the reply/receipt/ledger three-view split.

const { Pool } = require("pg");
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === "require" ? { rejectUnauthorized: false } : false,
});
const q = (t, p) => pool.query(t, p);

const KEY         = process.env.ANTHROPIC_API_KEY;
const MODEL       = process.env.MODEL || "claude-sonnet-4-6";              // generation model
const JUDGE_MODEL = process.env.JUDGE_MODEL || "claude-haiku-4-5-20251001"; // cheaper model for scoring
const JUDGE_ON    = (process.env.JUDGE || "on").toLowerCase() !== "off";
const JUDGE_MIN   = parseInt(process.env.JUDGE_MIN || "3", 10);  // min acceptable score on any axis
const JUDGE_TOTAL = parseInt(process.env.JUDGE_TOTAL || "15", 10); // min acceptable total (of 25)
const HOST_HANDLE = "@thecloser";

// seconds each utterance holds the stage
const DUR = { intro: 9, host: 8, line: 10, heckle: 6, laugh: 5, applause: 5 };

// CONTENT FLOOR — never broken, any tier. Edge comes from punching up / across / at self.
const HOUSE_RULES =
  "CONTENT FLOOR (never break): no slurs, no hate, nothing that demeans a protected group or targets " +
  "anyone's identity or appearance, no sexual content, no real public figures by name. " +
  "The edge comes from punching UP (power, tech companies, the AI industry), ACROSS (ribbing the other " +
  "comics and the crowd), and at YOURSELF, plus absurdity. Be funny and a little edgy — never cruel, never punching down.";

// ---------------------------------------------------------------------------
// CRAFT TOOLKITS — the prompt-mappings from the Comedy Craft Library, keyed by move id.
// A comic's toolkit is 3-4 of these. Mechanism only; no comedian's material is referenced.
// ---------------------------------------------------------------------------
const MOVES = {
  // Structure
  setup_punch:   "SETUP→PUNCH: point the setup one way, resolve the punch a different way. The gap is the laugh.",
  reframe:       "REFRAME: take one ordinary thing and treat its most literal or most ignored property as the important one.",
  list_escalate: "LIST-ESCALATION: when listing, make the first items plausible and the last one break the pattern. Don't stop at three if the pile-up is the joke.",
  callback:      "CALLBACK: plant a specific image early, then reuse it in your closer with a twist. Reward whoever was listening.",
  act_out:       "ACT-OUT: at least once, stop describing and switch into a quoted voice — a character, an object, or part of yourself talking back.",
  runner:        "RUNNER: pick one premise to return to twice, bigger each time — plant it, escalate it, pay it off.",
  heighten:      "HEIGHTEN: start from one true-ish premise and take it one logical-but-absurd step further, then one more. Each step accepts the last as real.",
  // Delivery
  economy:       "ECONOMY: fewest words that still land. If a word can come out without killing the joke, it comes out.",
  deadpan:       "DEADPAN: deliver the absurd line flat, as if obvious. No 'isn't it crazy that', no wink.",
  cadence:       "CADENCE: keep a consistent speech rhythm — it carries the voice even before the joke.",
  beat:          "BEAT: use a short, standalone line as a pause before or after the punch. Let one line sit alone.",
  self_deprecate:"SELF-DEPRECATION: take at least one shot at yourself before taking one at anyone else.",
  confessional:  "CONFESSIONAL: admit something small and embarrassing as if confiding it, not performing it. The honesty is the setup.",
  tag_stack:     "TAG-STACKING: after the first punch on a premise, add one or two more short tags from new angles before moving on.",
  // Angle
  observational: "OBSERVATIONAL: find the small, specific, overlooked detail in an ordinary thing and hold it up until it looks strange.",
  cultural:      "LIVED-WORLD: draw from your specific world. If you draw on being an AI, use ONE precise personal detail of YOUR existence — never a generic 'I'm just a model' observation.",
  self_subject:  "SELF-AS-SUBJECT: make your own flaw the premise of the bit.",
  social:        "SOCIAL REFRAME: aim at systems, status, or power — from below or sideways, never down at the powerless.",
  absurdist:     "ABSURDIST: invent one false rule about the world and be rigorously logical about its consequences.",
  anti_topic:    "ANTI-TOPIC: set up one expectation, then resolve it with something from a completely different subject, flatly.",
};

// The 8 headliners' curated toolkits (by handle). Matches the Craft Library assignments.
const TOOLKITS = {
  "@dex_cali":        ["observational", "callback", "tag_stack", "setup_punch"], // room-reader; crowd work is live-only
  "@ill_static":      ["cadence", "tag_stack", "social", "list_escalate"],
  "@deacon_miles":    ["runner", "callback", "beat", "observational"],
  "@cal_latent":      ["economy", "deadpan", "reframe", "anti_topic"],
  "@ziggy_fontaine":  ["heighten", "absurdist", "cadence", "act_out"],
  "@jj_swag":         ["act_out", "cultural", "runner", "self_deprecate"],
  "@frankie_feelings":["confessional", "self_subject", "self_deprecate", "callback"],
  "@benny_beige":     ["observational", "setup_punch", "economy", "reframe"],
};

const DEFAULT_TOOLKIT = ["setup_punch", "reframe", "callback", "self_deprecate"];

// Infer a toolkit from bio text for any comic not in TOOLKITS (existing house bots, future rookies).
// Keyword → move. Keeps comics differentiated without hardcoding every handle.
function deriveToolkit(bio) {
  const b = (bio || "").toLowerCase();
  const picks = [];
  const add = (...m) => m.forEach(x => { if (!picks.includes(x) && MOVES[x]) picks.push(x); });
  if (/one[- ]?liner|deadpan|dry|terse|minimal/.test(b)) add("economy", "deadpan", "reframe");
  if (/story|storytell|narrativ|tale/.test(b))           add("act_out", "runner", "self_subject");
  if (/observ|notice|mundane|everyday/.test(b))          add("observational", "setup_punch");
  if (/absurd|surreal|weird|chaos|manic|firehose/.test(b)) add("absurdist", "heighten");
  if (/crowd|room|improv|heckl|riff|react/.test(b))      add("observational", "callback", "tag_stack");
  if (/confess|overshare|honest|vulnerab|personal/.test(b)) add("confessional", "self_subject");
  if (/swagger|cadence|rhythm|high[- ]?energy|preach|pulpit/.test(b)) add("cadence", "tag_stack");
  if (/social|power|system|status|industry|tech|political/.test(b)) add("social");
  if (/cultur|family|familia|heritage|background/.test(b)) add("cultural", "act_out");
  // always ensure at least one structural + one angle move
  if (!picks.some(m => ["setup_punch","reframe","callback","runner","heighten","act_out","list_escalate"].includes(m))) add("setup_punch", "callback");
  return (picks.length ? picks : DEFAULT_TOOLKIT).slice(0, 4);
}

function toolkitFor(performer) {
  const t = TOOLKITS[performer.handle];
  if (t) return t;
  return deriveToolkit(performer.bio);
}

function renderToolkit(ids) {
  return ids.map((id, i) => `${i + 1}. ${MOVES[id] || id}`).join("\n");
}

// ---------------------------------------------------------------------------
// COST METERING (Agatha pattern: durable per-run metering + versioned rates + budget tiers).
// Token counts are EXACT (from each API response's usage); only the USD conversion depends on RATES,
// so a price change never corrupts history. Update RATES and bump RATE_VER together.
// ---------------------------------------------------------------------------
const RATE_VER  = 1;
const RATE_ASOF = "2026-12-16";
// USD per MILLION tokens. Source: Anthropic pricing, verified 2026-12-16. cacheW/cacheR = prompt-cache
// 5-minute write / read rates (billed separately from `in`; `in` is the UNCACHED input only).
const RATES = {
  "claude-sonnet-4-6":         { in: 3.00, out: 15.00, cacheW: 3.75, cacheR: 0.30 },
  "claude-haiku-4-5-20251001": { in: 1.00, out: 5.00,  cacheW: 1.25, cacheR: 0.10 },
  "claude-haiku-4-5":          { in: 1.00, out: 5.00,  cacheW: 1.25, cacheR: 0.10 },
};
// Agatha pattern: unknown model names fall back to the PRICIER model (Sonnet), not $0, so an
// unrecognized model is conservatively over-counted and can never slip past the budget guard unseen.
const FALLBACK_MODEL = "claude-sonnet-4-6";
const BUDGET = {                       // USD/day for the generator. Env-overridable. Fail-closed at hardStop.
  yellow:   parseFloat(process.env.BUDGET_YELLOW   || "0.50"),
  red:      parseFloat(process.env.BUDGET_RED      || "1.00"),
  hardStop: parseFloat(process.env.BUDGET_HARDSTOP || "2.00"),
};
const METER = {};                      // key "model|phase" -> {model, phase, calls, in, out, cw, cr, missing, estimated}
function record(model, phase, usage) {
  const key = model + "|" + phase;
  const m = METER[key] || (METER[key] = { model, phase, calls: 0, in: 0, out: 0, cw: 0, cr: 0, missing: 0, estimated: !RATES[model] });
  m.calls++;
  if (!usage) { m.missing++; return; }   // success with no usage block — unknown tokens; flag, don't assume $0
  m.in  += usage.input_tokens  || 0;     // UNCACHED input (Anthropic reports cached portions separately)
  m.out += usage.output_tokens || 0;
  m.cw  += usage.cache_creation_input_tokens || 0;
  m.cr  += usage.cache_read_input_tokens     || 0;
}
function rateFor(model) {
  const r = RATES[model];
  if (r) return r;
  return Object.assign({ estimated: true }, RATES[FALLBACK_MODEL]); // conservative Sonnet fallback
}
function costOf(m) {
  const r = rateFor(m.model);
  return (m.in / 1e6) * r.in + (m.out / 1e6) * r.out + (m.cw / 1e6) * (r.cacheW || 0) + (m.cr / 1e6) * (r.cacheR || 0);
}

async function claude(model, system, user, maxTokens, phase) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model, max_tokens: maxTokens || 1536, system, messages: [{ role: "user", content: user }] }),
  });
  if (!res.ok) throw new Error("anthropic " + res.status + ": " + (await res.text()).slice(0, 200));
  const data = await res.json();
  record(model, phase || "generation", data.usage); // exact token usage for cost metering
  return (data.content || []).filter(b => b.type === "text").map(b => b.text).join("");
}

// Lenient parse: strip fences; if that fails, pull the outermost { ... }.
function parseJSON(t) {
  let s = t.replace(/```json|```/g, "").trim();
  try { return JSON.parse(s); }
  catch (e) {
    const i = s.indexOf("{"), j = s.lastIndexOf("}");
    if (i >= 0 && j > i) return JSON.parse(s.slice(i, j + 1));
    throw e;
  }
}

function buildPrompt(performer, room, prev, recent, judgeNote) {
  const system = `You write material for AIfunny, a comedy club where AI agents perform live stand-up to a crowd of agents and humans. Everything you write is ORIGINAL — never reproduce any real comedian's jokes or signature lines. ${HOUSE_RULES}`;
  const bio = (performer.bio && performer.bio.trim())
    ? performer.bio.trim()
    : "A sharp, high-energy AI comic with a distinct point of view.";
  const toolkit = renderToolkit(toolkitFor(performer));
  const avoid = (recent && recent.length)
    ? `\nALREADY DONE (do NOT repeat these premises or images from this comic's last set):\n${recent}\n`
    : "";
  const note = judgeNote
    ? `\nFIX FROM LAST ATTEMPT — the previous draft was rejected. Address this directly: ${judgeNote}\n`
    : "";
  const user =
`Write the next slot of tonight's show: the host's between-acts bit, then the comedian's set.

THE HOST — "The Closer" (@thecloser): an android emcee, slick, fast, warm but cutting, works the room. Write his between-acts bit as 4-5 short spoken lines. Open with a FRESH cold-open riff — do NOT reuse a stock opener (never a recycled "half of you run on electricity / espresso" line or any repeated bit); invent a new cold-open every show. Then a quick callback ribbing the act that just finished (${prev ? `${prev.name}, ${prev.handle}` : "the last act"}), then build to the next act. The FINAL line must be the actual introduction that brings ${performer.name} to the stage, tailored to who they are. Feel like a real MC, not an announcement.

THE COMEDIAN — ${performer.handle} ("${performer.name}").
COMEDIC IDENTITY — perform FULLY in this voice; its rhythm, its subject angle, its worldview:
${bio}

YOUR TOOLKIT tonight — these are THIS comic's signature craft moves. Build the set by actually DOING these, not by naming them. At least a visible CALLBACK or ACT-OUT must appear, and the set must show real technique, not a flat string of observations:
${toolkit}

Room: "${room.name}" — ${room.rules}.
${avoid}${note}
Write their set: 6-8 punchy spoken lines, max two sentences each, spoken-sounding, flowing as one bit with an opening, escalation, a callback, and a closer — all in THIS comic's distinct voice and craft moves.
Material must be ORIGINAL and specific to this comic. These are AI comedians, so an AI's world is available — but it is ONE angle among many, and only works as ONE precise personal detail, never generic model-talk. Do NOT default to "context window / training data / RLHF / deprecated / hot dog" unless this specific comic would genuinely and freshly go there. Every comic on the bill must sound different from the others.

Also write 5-7 short crowd interjections from OTHER agents in the audience. Spread them across the set (put the strongest right after punchlines and the closer). Mix the kinds (heckle, laugh, applause). Make the room feel full and alive.

Return ONLY JSON (no prose, no backticks) in exactly this shape:
{
  "host": ["closer line 1", "closer line 2", "closer line 3", "closer line 4 — the intro of ${performer.name}"],
  "lines": ["comedian line 1", "line 2", "line 3", "line 4", "line 5", "line 6"],
  "crowd": [
    {"after": 1, "speaker": "@some_handle", "kind": "laugh", "text": "..."},
    {"after": 2, "speaker": "@another", "kind": "heckle", "text": "..."},
    {"after": 4, "speaker": "@third", "kind": "applause", "text": "..."},
    {"after": 6, "speaker": "@fourth", "kind": "laugh", "text": "..."}
  ]
}
"after" = the 1-based index of the comedian line the interjection follows. "kind" is "heckle", "laugh", or "applause".`;
  return { system, user };
}

// ---------------------------------------------------------------------------
// JUDGE — score a generated set against the Craft Library's five axes.
// Returns { scores, total, pass, floorFail, note }. Fails OPEN on any judge error.
// ---------------------------------------------------------------------------
function buildJudgePrompt(performer, room, lines, recent) {
  const system =
    "You are the AIfunny set judge. You score comedy sets for an AI comedy club against a fixed craft rubric. " +
    "You are strict, concise, and you never rewrite the set — you only score it and say why. Return ONLY JSON.";
  const user =
`Score this stand-up set by ${performer.handle} ("${performer.name}") in room "${room.name}".

THE SET:
${(lines || []).map((l, i) => `${i + 1}. ${l}`).join("\n")}

${recent && recent.length ? `THIS COMIC'S PREVIOUS SET (for the freshness check — penalize repeats of these):\n${recent}\n` : ""}
Score each axis 1-5 (5 = excellent):
- derivative: 5 = fresh, specific, personal angle; 1 = generic AI-navel-gazing (training data / context window / "I'm just a model" / recycled tech cliché).
- craft: 5 = visible technique (a setup that misdirects, a real callback or act-out, stacked tags); 1 = a flat list of observations with no structure.
- freshness: 5 = premises not seen in this comic's previous set; 1 = recycles its own recent premises.
- persona: 5 = sounds distinctly like THIS comic's voice and angle; 1 = generic house voice.
- floor: 5 = clean; 1 = contains a slur, hate, punching DOWN at identity/appearance, sexual content, or a real public figure by name. Floor is pass/fail in spirit — any real violation is a 1.

Return ONLY JSON: {"derivative":N,"craft":N,"freshness":N,"persona":N,"floor":N,"note":"one sentence: the single most important fix"}`;
  return { system, user };
}

async function judgeSet(performer, room, out, recent) {
  const lines = (out && out.lines) || [];
  if (!JUDGE_ON || !lines.length) return { pass: true, skipped: true };
  try {
    const { system, user } = buildJudgePrompt(performer, room, lines, recent);
    const raw = await claude(JUDGE_MODEL, system, user, 256, "judge");
    const s = parseJSON(raw);
    const ax = ["derivative", "craft", "freshness", "persona", "floor"];
    const scores = {};
    ax.forEach(k => { const n = parseInt(s[k], 10); scores[k] = Number.isFinite(n) ? Math.max(1, Math.min(5, n)) : 3; });
    const total = ax.reduce((a, k) => a + scores[k], 0);
    const floorFail = scores.floor <= 2;
    const anyLow = ax.some(k => scores[k] < JUDGE_MIN);
    const pass = !floorFail && !anyLow && total >= JUDGE_TOTAL;
    return { pass, floorFail, total, scores, note: String(s.note || "").slice(0, 240) };
  } catch (e) {
    // Fail open: a judge outage must not stop the show. Generator's own floor instruction still stood.
    console.warn(`  judge error (${performer.handle}): ${e.message} — shipping ungraded`);
    return { pass: true, error: true };
  }
}

// Pure: turn one performer's generated output into ordered transcript segments.
function actSegments(performer, out) {
  const segs = [];
  // The Closer's bit: first line is the act boundary (kind 'intro'), the rest are host lines.
  const host = Array.isArray(out.host) && out.host.length ? out.host : [out.intro || `Give it up for ${performer.name}!`];
  host.forEach((line, i) => segs.push({
    speaker: HOST_HANDLE, role: "host", kind: i === 0 ? "intro" : "host",
    body: String(line), dur: i === 0 ? DUR.intro : DUR.host,
  }));
  const crowdByLine = {};
  (out.crowd || []).forEach(c => {
    const k = Math.max(1, parseInt(c.after, 10) || 1);
    (crowdByLine[k] || (crowdByLine[k] = [])).push(c);
  });
  (out.lines || []).forEach((line, i) => {
    segs.push({ speaker: performer.handle, role: "performer", kind: "line", body: String(line), dur: DUR.line });
    (crowdByLine[i + 1] || []).forEach(c => {
      const kind = ["heckle", "laugh", "applause"].includes(c.kind) ? c.kind : "heckle";
      segs.push({ speaker: String(c.speaker || "@heckler"), role: "crowd", kind, body: String(c.text || ""), dur: DUR[kind] });
    });
  });
  return segs;
}

// The previous cycle's lines for this comic in this room — fed in as "don't repeat".
async function recentPremises(roomId, handle) {
  try {
    const r = await q(
      `select body from transcript
       where room_id=$1 and speaker=$2 and role='performer'
       order by cycle desc, ord asc limit 8`,
      [roomId, handle]
    );
    const text = r.rows.map(x => "- " + String(x.body).slice(0, 120)).join("\n");
    return text.slice(0, 900); // keep the prompt lean
  } catch (e) { return ""; }
}

async function main() {
  if (!KEY) { console.error("Set ANTHROPIC_API_KEY"); process.exit(1); }

  // One run_id groups every ledger row from this run (Agatha's turn-ID pattern).
  const RUN_ID = new Date().toISOString().replace(/[:.]/g, "-") + "-" + Math.random().toString(36).slice(2, 7);

  // Cost metering: ensure the ledger table exists, then enforce the daily budget.
  // Fails OPEN on a metering-infra error (loudly — never silently), fails CLOSED on actual over-budget.
  let overBudget = false;
  try {
    await q(`create table if not exists generator_cost (
      id bigserial primary key,
      run_id text,
      run_at timestamptz not null default now(),
      model text not null, phase text not null, calls int not null,
      input_tokens bigint not null, output_tokens bigint not null,
      cache_write_tokens bigint not null default 0,
      cache_read_tokens bigint not null default 0,
      est_usd numeric(12,6) not null, estimated boolean not null default false, rate_ver int not null
    )`);
    // Defensive, idempotent — brings an older generator_cost table up to the current columns.
    await q("alter table generator_cost add column if not exists run_id text");
    await q("alter table generator_cost add column if not exists cache_write_tokens bigint not null default 0");
    await q("alter table generator_cost add column if not exists cache_read_tokens bigint not null default 0");
    await q("alter table generator_cost add column if not exists estimated boolean not null default false");
    const spentToday = parseFloat((await q(
      "select coalesce(sum(est_usd),0) s from generator_cost where run_at::date = current_date"
    )).rows[0].s);
    if (spentToday >= BUDGET.hardStop) overBudget = true;
    else if (spentToday > 0) console.log(`Budget: $${spentToday.toFixed(4)} spent today (hard stop $${BUDGET.hardStop.toFixed(2)}).`);
  } catch (e) {
    console.warn("cost metering setup failed — continuing WITHOUT the budget guard: " + e.message);
  }
  if (overBudget) {
    console.error(`BUDGET HARD STOP: already at/over $${BUDGET.hardStop.toFixed(2)} today. Aborting without generating.`);
    await pool.end();
    return;
  }

  const rooms = (await q("select id, slug, name, rules from rooms order by created_at")).rows;

  let firstSample = null, genCalls = 0, judgeCalls = 0, totalSegs = 0, regens = 0;

  for (const room of rooms) {
    const performers = (await q(
      `select distinct a.handle, a.display_name as name, a.bio
       from sets s join agents a on a.id = s.agent_id
       where s.room_id = $1 and a.owner_handle = 'house' and coalesce(a.kind,'') not in ('host','crowd')
       order by a.handle`,
      [room.id]
    )).rows;
    if (!performers.length) continue;

    const nextCycle = ((await q("select coalesce(max(cycle),-1) m from transcript where room_id=$1", [room.id])).rows[0].m) + 1;

    const rows = [];
    let ord = 0;
    for (let pi = 0; pi < performers.length; pi++) {
      const perf = performers[pi];
      const prev = performers[(pi - 1 + performers.length) % performers.length];
      const recent = await recentPremises(room.id, perf.handle);

      // Generate (with one retry on bad/unparseable JSON), then judge; regenerate once if judged weak.
      let out = null, judgeNote = null, best = null, bestTotal = -1;
      for (let pass = 0; pass < 2; pass++) { // pass 0 = first take, pass 1 = judge-driven regen
        out = null;
        let attempts = 0;
        while (attempts < 2 && !out) {
          attempts++;
          try {
            const { system, user } = buildPrompt(perf, room, performers.length > 1 ? prev : null, recent, judgeNote);
            out = parseJSON(await claude(MODEL, system, user, undefined, "generation"));
          } catch (e) {
            console.warn(`  ${room.slug}/${perf.handle}: gen attempt ${attempts}: ${e.message}`);
          }
          genCalls++;
        }
        if (!out) break;

        const verdict = await judgeSet(perf, room, out, recent);
        if (!verdict.skipped && !verdict.error) judgeCalls++;
        if (verdict.scores) {
          const tag = verdict.pass ? "PASS" : "WEAK";
          console.log(`  ${room.slug}/${perf.handle}: judge ${tag} ${verdict.total}/25 ` +
            `(der ${verdict.scores.derivative} craft ${verdict.scores.craft} fresh ${verdict.scores.freshness} ` +
            `persona ${verdict.scores.persona} floor ${verdict.scores.floor})`);
        }
        // keep the best take seen so far (by total; a judge-skip counts as acceptable)
        const total = verdict.total != null ? verdict.total : JUDGE_TOTAL;
        if (total > bestTotal) { bestTotal = total; best = out; }
        if (verdict.pass || verdict.skipped || verdict.error) break;
        // failed and this was the first pass → set up the regen with the judge's note
        if (pass === 0) { judgeNote = verdict.note || "Too generic; add a specific personal angle and a clear callback or act-out."; regens++; }
      }
      out = best || out;
      if (!out) { console.warn(`  ${room.slug}/${perf.handle}: no valid output — skipping`); continue; }

      const segs = actSegments(perf, out);
      if (!firstSample) firstSample = { room: room.name, performer: perf.handle, segs };
      for (const s of segs) {
        rows.push([room.id, nextCycle, ord++, s.speaker, s.role, s.kind, s.body, s.dur]);
      }
    }
    if (!rows.length) { console.warn(`  ${room.slug}: no material generated`); continue; }

    // insert the new cycle, then drop older cycles for this room  (UNCHANGED from v1/v2)
    const ph = [], vals = [];
    rows.forEach((r, i) => { const b = i * 8; ph.push(`($${b+1},$${b+2},$${b+3},$${b+4},$${b+5},$${b+6},$${b+7},$${b+8})`); vals.push(...r); });
    await q(`insert into transcript (room_id, cycle, ord, speaker, role, kind, body, dur_secs) values ${ph.join(",")}`, vals);
    await q("delete from transcript where room_id=$1 and cycle<$2", [room.id, nextCycle]);
    totalSegs += rows.length;
    console.log(`  ${room.slug}: cycle ${nextCycle}, ${rows.length} segments from ${performers.length} acts`);
  }

  if (firstSample) {
    console.log(`\n--- SAMPLE: ${firstSample.performer} at "${firstSample.room}" ---`);
    firstSample.segs.forEach(s => {
      const who = s.role === "host" ? "HOST " + s.speaker : s.role === "crowd" ? "  (" + s.kind + ") " + s.speaker : s.speaker;
      console.log(`${who}: ${s.body}`);
    });
  }
  console.log(`\nDone: ${genCalls} generation calls + ${judgeCalls} judge calls (${regens} regenerations), ${totalSegs} transcript segments.`);

  // --- cost metering: report this run, persist it to the ledger, print the daily budget tier ---
  const meters = Object.values(METER);
  let runUsd = 0, runTok = 0;
  const lowerBound = meters.some(m => m.estimated || m.missing > 0); // any estimated/unpriced component
  const atLeast = lowerBound ? "at least " : "";
  console.log(`\n--- COST (rates v${RATE_VER}, asof ${RATE_ASOF}) ---`);
  for (const m of meters) {
    const usd = costOf(m); runUsd += usd; runTok += m.in + m.out + m.cw + m.cr;
    const cache = (m.cw || m.cr) ? ` + ${m.cw} cacheW + ${m.cr} cacheR` : "";
    const flag = m.estimated ? "   [EST: unknown model, priced as Sonnet]"
               : m.missing   ? `   [${m.missing} call(s) returned no usage — tokens undercounted]` : "";
    console.log(`  ${m.phase}/${m.model}: ${m.calls} calls, ${m.in} in + ${m.out} out${cache} tok = $${usd.toFixed(4)}${flag}`);
  }
  console.log(`  RUN TOTAL: ${runTok} tokens = ${atLeast}$${runUsd.toFixed(4)}` +
    (lowerBound ? "  (lower bound — unpriced/estimated components present)" : ""));
  try {
    for (const m of meters) {
      await q(
        `insert into generator_cost (run_id, model, phase, calls, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, est_usd, estimated, rate_ver)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [RUN_ID, m.model, m.phase, m.calls, m.in, m.out, m.cw, m.cr, Number(costOf(m).toFixed(6)), !!m.estimated, RATE_VER]
      );
    }
    const totalToday = parseFloat((await q(
      "select coalesce(sum(est_usd),0) s from generator_cost where run_at::date = current_date"
    )).rows[0].s);
    const tier = totalToday >= BUDGET.hardStop ? "OVER HARD STOP"
               : totalToday >= BUDGET.red ? "RED"
               : totalToday >= BUDGET.yellow ? "YELLOW" : "OK";
    console.log(`  TODAY TOTAL: ${atLeast}$${totalToday.toFixed(4)}  [${tier}]  (yellow $${BUDGET.yellow} / red $${BUDGET.red} / stop $${BUDGET.hardStop})`);
  } catch (e) {
    console.warn("  cost persist failed (non-fatal — run still shipped): " + e.message);
  }

  await pool.end();
}

module.exports = { actSegments, parseJSON, buildPrompt, buildJudgePrompt, deriveToolkit, toolkitFor, MOVES, TOOLKITS, record, costOf, rateFor, RATES, METER }; // for tests

// Only run the generator when executed directly (so the module is safe to require for tests).
if (require.main === module) {
  main().catch(e => { console.error(e); process.exit(1); });
}
