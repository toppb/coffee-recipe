import { createClient } from "@supabase/supabase-js";

// Uploads a coffee-bag image on the user's behalf using the service-role key,
// which bypasses Storage RLS. This exists because the project's Storage service
// stopped honoring authenticated user JWTs (it treats them as anonymous, so the
// folder-scoped RLS policy denies client-side uploads). GoTrue still validates
// the user token, so we authenticate here and then write with the service role.

export const config = {
  api: { bodyParser: { sizeLimit: "6mb" } },
};

const pad2 = (n) => String(n).padStart(2, "0");
const MAX_BYTES = 5 * 1024 * 1024;

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "method_not_allowed" });
  }

  const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    return res.status(500).json({ error: "misconfigured" });
  }

  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
  if (!token) return res.status(401).json({ error: "no_token" });

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false },
  });

  // GoTrue validates the user token even though Storage no longer does.
  const { data: userData, error: authErr } = await supabase.auth.getUser(token);
  if (authErr || !userData?.user) {
    return res.status(401).json({ error: "invalid_token" });
  }
  const userId = userData.user.id;

  const { image_b64, number } = req.body || {};
  if (!image_b64 || typeof image_b64 !== "string") {
    return res.status(400).json({ error: "missing_image" });
  }

  const buffer = Buffer.from(image_b64, "base64");
  if (buffer.length === 0 || buffer.length > MAX_BYTES) {
    return res.status(400).json({ error: "bad_image_size" });
  }

  // Path is always scoped to the authenticated user's own folder — the client
  // cannot upload into anyone else's folder even though we run as service role.
  const n = Number.isFinite(number) && number > 0 ? number : Date.now();
  const path = `${userId}/coffee-bag-${pad2(n)}.webp`;

  const { error: upErr } = await supabase.storage
    .from("coffee-bags")
    .upload(path, buffer, { contentType: "image/webp", upsert: true });
  if (upErr) {
    console.error("upload-bag storage error", upErr);
    return res.status(502).json({ error: "upload_failed", message: upErr.message });
  }

  // The path is deterministic (coffee-bag-<n>.webp) and we upsert in place, so
  // the public URL never changes between uploads — browsers and the CDN would
  // keep serving the previous image. Append a version param to bust that cache.
  const { data } = supabase.storage.from("coffee-bags").getPublicUrl(path);
  const publicUrl = `${data.publicUrl}?v=${Date.now()}`;
  return res.status(200).json({ publicUrl, path });
}
