// Phone waterfall: LeadMagic -> Prospeo -> People Data Labs, every number checked by Trestle Real Contact.
// Email waterfall (mode "email"): LeadMagic -> Prospeo -> People Data Labs, verified work emails only.
// Runs on Supabase (Edge Function). API keys live in Supabase secrets, never in the web page.
//
// Required secrets (Supabase dashboard -> Edge Functions -> Secrets):
//   LEADMAGIC_API_KEY, PROSPEO_API_KEY, PDL_API_KEY, TRESTLE_API_KEY
// SUPABASE_URL and SUPABASE_ANON_KEY are provided automatically by Supabase.
//
// The page sends a small batch of contacts; this returns what was found. The page saves results.

// ---- What counts as a "real" number (Trestle). Tweak here. ----
const OK_GRADES = ["A", "B", "C"]; // Trestle: A = real & contactable, F = bad lead
const MIN_ACTIVITY = 31; // Trestle: 30 or below = likely disconnected / nobody answers

const MAX_BATCH = 25;
const CONCURRENCY = 2; // keep low so Trestle's per-second limit isn't hit

type Contact = {
  contact_key: string;
  name?: string;
  first_name?: string;
  last_name?: string;
  company?: string;
  website?: string;
  linkedin_url?: string;
  email?: string;
  pending_phone?: string; // found earlier but Trestle couldn't check it then
  pending_source?: string;
};

type Found = { phone: string; email?: string };
type Check = { real: boolean; grade: string | null; activity: number | null; line_type: string | null; valid: boolean | null; reason: string };

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const env = (k: string) => Deno.env.get(k) || "";

// fetch with a timeout and a couple of retries on 429 / 5xx
async function call(url: string, init: RequestInit, tries = 3): Promise<Response> {
  for (let i = 0; ; i++) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 20000);
    try {
      const r = await fetch(url, { ...init, signal: ctl.signal });
      if ((r.status === 429 || r.status >= 500) && i < tries - 1) {
        const ra = parseFloat(r.headers.get("retry-after") || "");
        await new Promise((s) => setTimeout(s, (isFinite(ra) ? ra : 2 ** i) * 1000));
        continue;
      }
      return r;
    } catch (e) {
      if (i >= tries - 1) throw e;
      await new Promise((s) => setTimeout(s, 1000 * 2 ** i));
    } finally {
      clearTimeout(t);
    }
  }
}

// Normalize to E.164 (+15551234567). 10-digit numbers are assumed US.
function e164(raw: unknown): string {
  const s = String(raw || "").trim();
  if (!s || s.includes("*")) return ""; // masked / not revealed
  const d = s.replace(/\D/g, "");
  if (s.startsWith("+")) return d.length >= 8 ? "+" + d : "";
  if (d.length === 10) return "+1" + d;
  if (d.length === 11 && d.startsWith("1")) return "+" + d;
  return d.length >= 8 ? "+" + d : "";
}

const fullName = (c: Contact) => (c.name || [c.first_name, c.last_name].filter(Boolean).join(" ")).trim();

// ---------------- Providers ----------------
// Each returns a phone (and maybe a work email), or null. Throws only on auth / credit problems.

async function leadMagic(c: Contact): Promise<Found | null> {
  if (!c.linkedin_url) return null; // LeadMagic needs a LinkedIn URL
  const body: Record<string, string> = { profile_url: c.linkedin_url };
  if (c.email) body.work_email = c.email;
  const r = await call("https://api.leadmagic.io/v1/people/mobile-finder", {
    method: "POST",
    headers: { "X-API-Key": env("LEADMAGIC_API_KEY"), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (r.status === 401 || r.status === 402 || r.status === 403) throw new Error("LeadMagic " + r.status + ": check key / credits");
  if (!r.ok) return null;
  const j = await r.json().catch(() => ({}));
  const phone = e164(j?.mobile_number);
  return phone ? { phone } : null;
}

async function prospeo(c: Contact): Promise<Found | null> {
  const data: Record<string, string> = {};
  if (c.linkedin_url) data.linkedin_url = c.linkedin_url;
  const nm = fullName(c);
  if (nm) data.full_name = nm;
  if (c.website) data.company_website = c.website;
  if (c.company) data.company_name = c.company;
  if (c.email) data.email = c.email;
  if (!data.linkedin_url && !(nm && (data.company_website || data.company_name))) return null;
  const r = await call("https://api.prospeo.io/enrich-person", {
    method: "POST",
    headers: { "X-KEY": env("PROSPEO_API_KEY"), "Content-Type": "application/json" },
    body: JSON.stringify({ only_verified_mobile: true, data }),
  });
  const j = await r.json().catch(() => ({}));
  if (j?.error_code === "INVALID_API_KEY" || j?.error_code === "INSUFFICIENT_CREDITS") throw new Error("Prospeo: " + j.error_code);
  if (!r.ok || j?.error) return null; // NO_MATCH etc. (free)
  const m = j?.person?.mobile || {};
  const phone = e164(m.mobile_international || m.mobile);
  const em = j?.person?.email?.email;
  return phone ? { phone, email: em && !String(em).includes("*") ? em : undefined } : null;
}

async function pdl(c: Contact): Promise<Found | null> {
  const p = new URLSearchParams({ min_likelihood: "6", required: "mobile_phone OR phone_numbers" });
  if (c.linkedin_url) p.set("profile", c.linkedin_url);
  else {
    const nm = fullName(c);
    const co = c.website || c.company;
    if (!nm || !co) return null;
    p.set("name", nm);
    p.set("company", co);
  }
  if (c.email) p.set("email", c.email);
  const r = await call("https://api.peopledatalabs.com/v5/person/enrich?" + p.toString(), {
    headers: { "X-Api-Key": env("PDL_API_KEY") },
  });
  if (r.status === 401 || r.status === 402 || r.status === 403) throw new Error("People Data Labs " + r.status + ": check key / credits");
  if (!r.ok) return null; // 404 = no match
  const j = await r.json().catch(() => ({}));
  const d = j?.data || {};
  const phone = e164(d.mobile_phone) || e164(Array.isArray(d.phone_numbers) ? d.phone_numbers[0] : "");
  const em = typeof d.work_email === "string" ? d.work_email : undefined;
  return phone ? { phone, email: em } : null;
}

const PROVIDERS: [string, (c: Contact) => Promise<Found | null>, string][] = [
  ["LeadMagic", leadMagic, "LEADMAGIC_API_KEY"],
  ["Prospeo", prospeo, "PROSPEO_API_KEY"],
  ["People Data Labs", pdl, "PDL_API_KEY"],
];

// ---------------- Email providers (mode "email") ----------------
// Each returns a verified work email or null. Throws only on auth / credit problems. All charge only on a find.

const domainOf = (w?: string) =>
  (w || "").trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/^www\./, "").split(/[\/?#:]/)[0];
const goodEmail = (e: unknown) => {
  const s = typeof e === "string" ? e.trim() : "";
  return s && !s.includes("*") && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s) && !/\.placeholder@/i.test(s) ? s : "";
};

async function leadMagicEmail(c: Contact): Promise<string | null> {
  const body: Record<string, string> = {};
  const nm = fullName(c);
  const dom = domainOf(c.website);
  if (c.first_name) body.first_name = c.first_name;
  if (c.last_name) body.last_name = c.last_name;
  if (!c.first_name && nm) body.full_name = nm;
  if (dom) body.domain = dom;
  else if (c.company) body.company_name = c.company;
  if (c.linkedin_url) body.profile_url = c.linkedin_url;
  if (!c.linkedin_url && !(nm && (dom || c.company))) return null;
  const r = await call("https://api.leadmagic.io/v1/people/email-finder", {
    method: "POST",
    headers: { "X-API-Key": env("LEADMAGIC_API_KEY"), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (r.status === 401 || r.status === 402 || r.status === 403) throw new Error("LeadMagic " + r.status + ": check key / credits");
  if (!r.ok) return null;
  const j = await r.json().catch(() => ({}));
  return j?.status === "valid" ? goodEmail(j?.email) || null : null;
}

async function prospeoEmail(c: Contact): Promise<string | null> {
  const data: Record<string, string> = {};
  if (c.linkedin_url) data.linkedin_url = c.linkedin_url;
  const nm = fullName(c);
  if (nm) data.full_name = nm;
  if (c.website) data.company_website = c.website;
  if (c.company) data.company_name = c.company;
  if (!data.linkedin_url && !(nm && (data.company_website || data.company_name))) return null;
  const r = await call("https://api.prospeo.io/enrich-person", {
    method: "POST",
    headers: { "X-KEY": env("PROSPEO_API_KEY"), "Content-Type": "application/json" },
    body: JSON.stringify({ only_verified_email: true, data }), // no mobile lookup: 1 credit, only if found
  });
  const j = await r.json().catch(() => ({}));
  if (j?.error_code === "INVALID_API_KEY" || j?.error_code === "INSUFFICIENT_CREDITS") throw new Error("Prospeo: " + j.error_code);
  if (!r.ok || j?.error) return null;
  const em = j?.person?.email || {};
  return em.status && em.status !== "VERIFIED" ? null : goodEmail(em.email) || null;
}

async function pdlEmail(c: Contact): Promise<string | null> {
  const p = new URLSearchParams({ min_likelihood: "6", required: "work_email" }); // only charged when a work email comes back
  if (c.linkedin_url) p.set("profile", c.linkedin_url);
  else {
    const nm = fullName(c);
    const co = c.website || c.company;
    if (!nm || !co) return null;
    p.set("name", nm);
    p.set("company", co);
  }
  const r = await call("https://api.peopledatalabs.com/v5/person/enrich?" + p.toString(), {
    headers: { "X-Api-Key": env("PDL_API_KEY") },
  });
  if (r.status === 401 || r.status === 402 || r.status === 403) throw new Error("People Data Labs " + r.status + ": check key / credits");
  if (!r.ok) return null;
  const j = await r.json().catch(() => ({}));
  const d = j?.data || {};
  const pro = Array.isArray(d.emails) ? d.emails.find((e: { type?: string; address?: string }) => e?.type === "professional" && goodEmail(e?.address)) : null;
  return goodEmail(d.work_email) || (pro ? goodEmail(pro.address) : "") || null;
}

const EMAIL_PROVIDERS: [string, (c: Contact) => Promise<string | null>, string][] = [
  ["LeadMagic", leadMagicEmail, "LEADMAGIC_API_KEY"],
  ["Prospeo", prospeoEmail, "PROSPEO_API_KEY"],
  ["People Data Labs", pdlEmail, "PDL_API_KEY"],
];

async function runEmail(c: Contact) {
  const tried: { provider: string; result: string }[] = [];
  for (const [name, fn, key] of EMAIL_PROVIDERS) {
    if (!env(key)) { tried.push({ provider: name, result: "skipped (no API key set)" }); continue; }
    const em = await fn(c); // throws on bad key / no credits -> run stops
    if (em) { tried.push({ provider: name, result: em }); return { contact_key: c.contact_key, email: em, email_source: name, tried }; }
    tried.push({ provider: name, result: "no email" });
  }
  return { contact_key: c.contact_key, email: null, email_source: null, tried };
}

// ---------------- Trestle ----------------
// If Trestle can't be used (no credits left, bad key, outage), the waterfall KEEPS GOING without it:
// the first number found is saved as "not checked by Trestle" instead of stopping the run.
let trestleDown = ""; // set once Trestle is out for this request; later checks are skipped

const sleep = (ms: number) => new Promise((s) => setTimeout(s, ms));

// Returns the check, or null when Trestle couldn't be used for this number.
async function trestle(c: Contact, phone: string): Promise<Check | null> {
  if (trestleDown || !env("TRESTLE_API_KEY")) return null;
  const p = new URLSearchParams({ name: fullName(c) || "Unknown", phone });
  if (c.email) p.set("email", c.email);
  if (c.company) p.set("business.name", c.company);
  const url = "https://api.trestleiq.com/2.0/real_contact?" + p.toString();
  for (let attempt = 0; ; attempt++) {
    let r: Response;
    try { r = await call(url, { headers: { "x-api-key": env("TRESTLE_API_KEY") } }, 1); }
    catch { return null; } // network trouble: treat this one as unchecked
    if (r.status === 401 || r.status === 403) { trestleDown = "Trestle key not accepted (" + r.status + ")"; return null; }
    if (r.status === 429) {
      const t = await r.text().catch(() => "");
      if (/QUOTA/i.test(t)) { trestleDown = "Trestle credits used up"; return null; }
      if (attempt < 4) { await sleep(2000 * 2 ** attempt); continue; } // too fast: wait and retry
      return null; // still rate-limited: save this one unchecked
    }
    if (!r.ok) return null;
    const j = await r.json().catch(() => ({}));
    const ph = j?.phone || {};
    const grade = ph.contact_grade ?? null;
    const activity = typeof ph.activity_score === "number" ? ph.activity_score : null;
    const valid = typeof ph.is_valid === "boolean" ? ph.is_valid : null;
    let reason = "";
    if (valid !== true) reason = "not a valid number";
    else if (!grade || !OK_GRADES.includes(grade)) reason = "contact grade " + (grade || "unknown");
    else if (activity !== null && activity < MIN_ACTIVITY) reason = "activity score " + activity + " (likely disconnected)";
    return { real: !reason, grade, activity, line_type: ph.line_type ?? null, valid, reason: reason || "real contact" };
  }
}

// ---------------- One contact through the waterfall ----------------
async function runOne(c: Contact) {
  const tried: { provider: string; result: string }[] = [];
  let email: string | undefined;
  // A number found on an earlier run that was never checked: check it first, resume after its provider.
  let start = 0;
  if (c.pending_phone && c.pending_source) {
    const idx = PROVIDERS.findIndex(([n]) => n === c.pending_source);
    const chk = await trestle(c, c.pending_phone);
    if (!chk) {
      tried.push({ provider: c.pending_source, result: c.pending_phone + " → saved, not checked by Trestle" });
      return { contact_key: c.contact_key, phone: c.pending_phone, phone_source: c.pending_source, check: null, unchecked: true, tried };
    }
    tried.push({ provider: c.pending_source, result: c.pending_phone + " → " + chk.reason + " (re-checked)" });
    if (chk.real) return { contact_key: c.contact_key, phone: c.pending_phone, phone_source: c.pending_source, check: chk, tried };
    start = idx + 1;
  }
  for (const [name, fn, key] of PROVIDERS.slice(start)) {
    if (!env(key)) { tried.push({ provider: name, result: "skipped (no API key set)" }); continue; }
    const f = await fn(c); // throws on bad provider key / no provider credits -> run stops
    if (!f) { tried.push({ provider: name, result: "no number" }); continue; }
    if (f.email && !c.email && !email) email = f.email;
    const chk = await trestle(c, f.phone);
    if (!chk) {
      // Trestle unavailable: keep the first number found (same as the manual upload flow).
      tried.push({ provider: name, result: f.phone + " → saved, not checked by Trestle" });
      return { contact_key: c.contact_key, phone: f.phone, phone_source: name, check: null, unchecked: true, email, tried };
    }
    tried.push({ provider: name, result: f.phone + " → " + chk.reason });
    if (chk.real) return { contact_key: c.contact_key, phone: f.phone, phone_source: name, check: chk, email, tried };
  }
  return { contact_key: c.contact_key, phone: null, phone_source: null, check: null, email, tried };
}

// ---------------- HTTP handler ----------------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  // Only signed-in dashboard users can spend credits (the public anon key alone is not enough).
  const auth = req.headers.get("Authorization") || "";
  const who = await fetch(env("SUPABASE_URL") + "/auth/v1/user", {
    headers: { Authorization: auth, apikey: env("SUPABASE_ANON_KEY") },
  });
  if (!who.ok) return json({ error: "Please sign in to the dashboard first." }, 401);

  let body: { contacts?: Contact[]; skip_trestle?: string; mode?: string };
  try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400); }
  const list = (body.contacts || []).filter((c) => c && c.contact_key).slice(0, MAX_BATCH);

  // The page passes skip_trestle once an earlier batch found Trestle out, so we don't keep knocking.
  trestleDown = body.skip_trestle || (env("TRESTLE_API_KEY") ? "" : "TRESTLE_API_KEY is not set");

  const results: unknown[] = new Array(list.length);
  let fatal = "";
  let next = 0;
  async function worker() {
    while (!fatal && next < list.length) {
      const i = next++;
      try { results[i] = body.mode === "email" ? await runEmail(list[i]) : await runOne(list[i]); }
      catch (e) { fatal = (e as Error).message; }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return json({ results: results.filter(Boolean), error: fatal || undefined, trestle_down: trestleDown || undefined });
});
