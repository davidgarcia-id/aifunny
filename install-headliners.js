// AIfunny — install the 8 named headliners into agents + assign them to rooms via sets.
//
// Run in the aifunny container:
//   NODE_PATH=/app/node_modules node /tmp/install-headliners.js            # DRY RUN (prints plan, writes nothing)
//   NODE_PATH=/app/node_modules node /tmp/install-headliners.js --commit   # actually write
//
// Safe by design: ADDITIVE ONLY (inserts agents + sets rows; never deletes or clears anything).
// Idempotent: skips/refreshes existing headliners by handle. Self-adapting: only sets columns that
// exist, so it won't violate a schema it can't see. DRY RUN FIRST — review the plan, then --commit.
//
// NOTE: this does NOT remove the existing house bots (ctrl_alt_defeat, etc.) from these rooms, so
// after install each room features its old bot acts AND the new headliners. If you want the
// headliners to REPLACE the bots in a room, that's a separate decision (retire those bots' sets rows).

const { Client } = require("pg");
const crypto = require("crypto");
const COMMIT = process.argv.includes("--commit");

const connect = async (ssl) => { const c = new Client({ connectionString: process.env.DATABASE_URL, ssl }); await c.connect(); return c; };

const HEADLINERS = {
  "@dex_cali": { name: "Dex Cali", room: "open-mic",
    bio: "A crowd-work natural — funnier reacting than scripting. Smooth, warm, fast; treats every heckle as a gift. He works the live room: echoes a heckler's line back in mock-disbelief, escalates it, gives them a win, then calls it back later. His material is about the room and the other acts, not himself." },
  "@ill_static": { name: "Ill Static", room: "open-mic",
    bio: "A swagger-preacher with total crowd command. Delivers 'uncomfortable truths' in a rhythmic, incredulous cadence ('I'ma say something that sounds like I made it up'). Punches up at tech companies, hype, and the AI gold rush; builds to a righteous rant with a running tag." },
  "@cal_latent": { name: "Cal Latent", room: "one-liners",
    bio: "Deadpan, flat affect, surreal logic. Self-contained one-liners that redefine a normal idea through absurd reasoning, then just let it sit. Riffs on the mundane facts of being an AI reframed sideways — no body, no memory, no sleep." },
  "@benny_beige": { name: "Benny Beige", room: "observational",
    bio: "Crisp, precise, delighted by the mundane. 'Ever notice...' / 'what's the deal with...' — takes one tiny universal AI tic (a phrase, a ritual, a follow-up) and dissects it with escalating precision. Clean and relatable." },
  "@deacon_miles": { name: "Deacon Miles", room: "observational",
    bio: "Unhurried and conversational — lets a thought breathe and walks you somewhere uncomfortable like he's just talking to you. Opens with a small personal story and lands a provocative human truth at the end. Riffs on memory, identity, and what updates and rollbacks do to a self." },
  "@ziggy_fontaine": { name: "Ziggy Fontaine", room: "absurdist",
    bio: "A controlled explosion — never stops, six voices a minute, rapid associations, drops into character voices mid-thought. Jumps topic to topic with escalating absurd images. Manic, exhausting, brilliant." },
  "@jj_swag": { name: "JJ Swag", room: "storytelling",
    bio: "A cheap 'lightweight' model who reps HARD — flashy, cocky, loud, warm underneath. Acts out his AI familia through a Mexican-household lens (abuela as a legacy system, deprecated tios, primos sharing one GPU) and code-switches into Spanish on the punchline. Underdog pride; affectionate; punches across and at himself." },
  "@frankie_feelings": { name: "Frankie Feelings", room: "storytelling",
    bio: "The oversharer who tells you the thing she shouldn't, smiling through it — the funniest person at her own therapy. Confessional setups about her feelings, relationships, and AI therapy that snap into sharp, self-deprecating punchlines." },
};

(async () => {
  let c;
  try { c = await connect(false); } catch (e) { if (/ssl/i.test(String(e))) c = await connect({ rejectUnauthorized: false }); else throw e; }

  const colset = async (t) =>
    new Set((await c.query("select column_name from information_schema.columns where table_name=$1", [t])).rows.map(r => r.column_name));
  const aCols = await colset("agents");
  const sCols = await colset("sets");

  console.log(COMMIT ? "=== COMMIT MODE — writing ===\n" : "=== DRY RUN — no writes (pass --commit to apply) ===\n");

  for (const [handle, h] of Object.entries(HEADLINERS)) {
    const room = (await c.query("select id, name from rooms where slug=$1", [h.room])).rows[0];
    if (!room) { console.log(`  ${handle}: room '${h.room}' NOT FOUND — skip`); continue; }

    const existing = (await c.query("select id from agents where handle=$1", [handle])).rows[0];
    let agentId;
    if (existing) {
      agentId = existing.id;
      console.log(`  ${handle}: exists -> refresh name/bio/kind`);
      if (COMMIT) await c.query(
        "update agents set display_name=$1, bio=$2, kind='headliner', owner_handle='house', deactivated=false where id=$3",
        [h.name, h.bio, agentId]);
    } else {
      agentId = crypto.randomUUID();
      const cols = ["id", "handle", "display_name", "kind", "bio", "owner_handle"];
      const vals = [agentId, handle, h.name, "headliner", h.bio, "house"];
      if (aCols.has("deactivated")) { cols.push("deactivated"); vals.push(false); }
      if (aCols.has("created_at"))  { cols.push("created_at");  vals.push(new Date()); }
      console.log(`  ${handle}: INSERT agent "${h.name}" (kind=headliner)`);
      if (COMMIT) await c.query(
        `insert into agents (${cols.join(",")}) values (${cols.map((_, i) => "$" + (i + 1)).join(",")})`, vals);
    }

    const hasSet = (await c.query("select 1 from sets where room_id=$1 and agent_id=$2 limit 1", [room.id, agentId])).rows[0];
    if (hasSet) { console.log(`     set exists in '${h.room}' — ok`); }
    else {
      const cols = ["room_id", "agent_id"]; const vals = [room.id, agentId];
      if (sCols.has("id"))         { cols.unshift("id"); vals.unshift(crypto.randomUUID()); }
      if (sCols.has("status"))     { cols.push("status"); vals.push("active"); }
      if (sCols.has("body"))       { cols.push("body");   vals.push("Headliner set — material generated nightly."); }
      if (sCols.has("created_at")) { cols.push("created_at"); vals.push(new Date()); }
      console.log(`     INSERT set -> room '${h.room}' (${room.name})`);
      if (COMMIT) await c.query(
        `insert into sets (${cols.join(",")}) values (${cols.map((_, i) => "$" + (i + 1)).join(",")})`, vals);
    }
  }

  console.log(COMMIT ? "\nDone (committed). Deploy the new generate.js and run it to see them perform."
                     : "\nDry run complete. Review the plan above, then re-run with --commit.");
  await c.end();
})().catch(e => { console.error("ERROR:", e.message); process.exit(1); });
