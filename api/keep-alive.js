import { createClient } from "@supabase/supabase-js";

// Called once a day by the Vercel cron in vercel.json. Supabase pauses Free
// plan projects after about a week of low database activity, so this makes a
// few small reads. It only uses the public anon key and returns no data.

const TABLES = ["profiles", "coffees"];

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "method_not_allowed" });
  }

  const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
  const anonKey = process.env.VITE_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !anonKey) {
    console.error("keep-alive: missing Supabase URL or anon key");
    return res.status(500).json({ error: "misconfigured" });
  }

  const supabase = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false },
  });

  for (const table of TABLES) {
    const { error } = await supabase.from(table).select("id").limit(1);
    if (error) {
      console.error(`keep-alive: ${table} query failed`, error);
      return res.status(502).json({ error: "query_failed" });
    }
  }
  return res.status(200).json({ ok: true });
}
