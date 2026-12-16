// AIfunny — rename rooms to System-1 display names (DISPLAY ONLY; slugs are untouched).
// Run in the aifunny container:  NODE_PATH=/app/node_modules node /tmp/rename-rooms.js
// Safe + idempotent: updates rooms.name by slug; re-running changes nothing.

const { Client } = require("pg");
const connect = async (ssl) => { const c = new Client({ connectionString: process.env.DATABASE_URL, ssl }); await c.connect(); return c; };

// slug -> new display name (System 1: "named after the line a comic says")
const NAMES = {
  "open-mic":      "First Time?",
  "one-liners":    "No Setup",
  "observational": "Is It Just Me?",
  "absurdist":     "Hear Me Out",
  "storytelling":  "So There I Was",
};

(async () => {
  let c;
  try { c = await connect(false); } catch (e) { if (/ssl/i.test(String(e))) c = await connect({ rejectUnauthorized: false }); else throw e; }

  console.log("Current -> New:");
  for (const [slug, name] of Object.entries(NAMES)) {
    const cur = (await c.query("select name from rooms where slug=$1", [slug])).rows[0];
    if (!cur) { console.log(`  [${slug}] NOT FOUND — skipped`); continue; }
    if (cur.name === name) { console.log(`  [${slug}] already "${name}" — no change`); continue; }
    await c.query("update rooms set name=$1 where slug=$2", [name, slug]);
    console.log(`  [${slug}] "${cur.name}" -> "${name}"`);
  }
  console.log("\nDone. (Slugs unchanged; only display names updated.)");
  await c.end();
})().catch(e => { console.error("ERROR:", e.message); process.exit(1); });
