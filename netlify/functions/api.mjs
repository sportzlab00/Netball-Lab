// Netball Lab data API: anyone can read plans and athletes; only someone with the admin password can change them.
// Set the password in Netlify: Site configuration > Environment variables > ADMIN_PASSWORD.
import { getStore } from "@netlify/blobs";
import Anthropic from "@anthropic-ai/sdk";

const COLS = ["plans", "athletes"];
const json = (d, status = 200) => new Response(JSON.stringify(d), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });


// "Read my plan": turns a pasted plan, Word text, PDF or photo into the plan form's fields.
// Uses Netlify AI Gateway, which supplies the AI key automatically on credit-based plans.
const BANDS = { junior: ["Mini Labs (6–9)", "Big Labs (10–15)"], senior: ["Open Age"], academy: ["Junior Academy", "Individuals", "Performance squad"] };
const PHASES = ["Warm-up", "Skill drill", "Game play", "Cool-down"];
const planPrompt = (prog) => `You turn a netball coach's session plan into JSON for The Netball Lab Academy coaching app (Australia).
Reply with ONLY one JSON object, no other text, of this shape:
{"title":string,"prog":one of ["junior","senior","academy"],"band":string,"focus":string (main skill focus, e.g. "Footwork", "Shooting", "Defence", or ""),"duration":number of minutes,"group":string e.g. "10–24 players","overview":string (1–2 sentences on what players learn/do),"equipment":[strings, one item each],"safety":string (one note per line),"wet":string (small space or no-court version),"activities":[{"phase":one of ${JSON.stringify(PHASES)},"name":string,"mins":number,"setup":string,"run":string (how it runs),"points":[coaching points as strings],"easier":string,"harder":string}]}
Rules: keep the coach's own wording and every detail; put each piece in the field it best fits; never invent drills, numbers or equipment that are not in the plan — use "" or [] when something is missing.
Programs and age groups: "junior" uses ${JSON.stringify(BANDS.junior)} (ages 6–9 → Mini Labs, ages 10–15 → Big Labs); "senior" uses ${JSON.stringify(BANDS.senior)}; "academy" is for academy, squad, development or performance programs and uses ${JSON.stringify(BANDS.academy)} ("Individuals" for one-on-one sessions with a single athlete). The band must belong to the chosen program.
The coach has the "${prog}" program open; use it if the plan doesn't say. If duration is missing, add up the activity minutes.`;

async function readPlan(req) {
  if (!process.env.ANTHROPIC_API_KEY) return json({ error: "ai_unavailable" }, 503);
  const b = await req.json().catch(() => null);
  if (!b || typeof b !== "object") return json({ error: "bad_request" }, 400);
  const prog = BANDS[b.prog] ? b.prog : "junior";
  const content = [];
  // A plan can come as several files (e.g. two photos, or page 1 and page 2), in order.
  const parts = Array.isArray(b.parts) ? b.parts.slice(0, 8) : [];
  if (b.pdf) parts.push({ kind: "pdf", data: b.pdf });
  if (b.image) parts.push({ kind: "image", data: b.image, mediaType: b.mediaType });
  parts.forEach((pt, i) => {
    if (!pt || !pt.data) return;
    if (parts.length > 1) content.push({ type: "text", text: `File ${i + 1}${pt.name ? ` (${String(pt.name).slice(0, 80)})` : ""}:` });
    if (pt.kind === "pdf") content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: String(pt.data) } });
    else if (pt.kind === "image") content.push({ type: "image", source: { type: "base64", media_type: /^image\/(jpeg|png|gif|webp)$/.test(pt.mediaType) ? pt.mediaType : "image/jpeg", data: String(pt.data) } });
    else if (pt.kind === "text") content.push({ type: "text", text: `"""\n${String(pt.data).slice(0, 60000)}\n"""` });
  });
  const text = String(b.text || "").slice(0, 60000);
  if (!content.length && text.trim().length < 20) return json({ error: "empty" }, 400);
  content.push({ type: "text", text: planPrompt(prog) + (parts.length > 1 ? "\n\nThe plan is split across the attached files or pages, in order. Combine them into ONE plan; don't repeat anything that appears on more than one page." : "") + (text.trim() ? `\n\nPLAN TEXT:\n"""\n${text}\n"""` : (parts.length > 1 ? "" : "\n\nThe plan is in the attached file.")) });
  try {
    const client = new Anthropic();
    const msg = await client.messages.create(
      { model: process.env.PLAN_MODEL || "claude-haiku-5-5", max_tokens: 6000, messages: [{ role: "user", content }] },
      { signal: AbortSignal.timeout(55000) }
    );
    const out = msg.content.filter(c => c.type === "text").map(c => c.text).join("");
    const s = out.indexOf("{"), e = out.lastIndexOf("}");
    if (s < 0 || e < s) return json({ error: "unreadable" }, 422);
    return json({ plan: JSON.parse(out.slice(s, e + 1)) });
  } catch (err) {
    console.error("read-plan failed", err && err.status, err && err.message);
    const st = err && err.status;
    return json({ error: err && err.name === "TimeoutError" ? "timeout" : st === 429 ? "busy" : st === 413 ? "too_large" : st === 401 || st === 403 ? "ai_unavailable" : "failed" }, 502);
  }
}

export default async (req) => {
  const store = getStore({ name: "netball-lab", consistency: "strong" });
  const parts = new URL(req.url).pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  const pw = process.env.ADMIN_PASSWORD;
  const isAdmin = !!pw && req.headers.get("x-admin-key") === pw;

  if (req.method === "GET" && parts[0] === "data") {
    const out = {};
    for (const c of COLS) {
      const { blobs } = await store.list({ prefix: c + "/" });
      const docs = await Promise.all(blobs.map(async b => {
        const v = await store.get(b.key, { type: "json" });
        return v ? { ...v, id: b.key.slice(c.length + 1) } : null;
      }));
      out[c] = docs.filter(Boolean);
    }
    return json(out);
  }

  if (req.method === "POST" && parts[0] === "login") {
    if (!pw) return json({ error: "no_password_set" }, 500);
    return json({ ok: isAdmin }, isAdmin ? 200 : 401);
  }

  if (req.method === "POST" && parts[0] === "read-plan") {
    if (!isAdmin) return json({ error: "unauthorised" }, 401);
    return readPlan(req);
  }

  // Files (Word, PDF, images, videos) are stored in pieces of up to 3 MB, because Netlify
  // functions can only send or receive about 4.5 MB at a time. The app joins the pieces back up.
  if (parts[0] === "files") {
    const [, fid, n] = parts;
    if (!fid || !/^[\w-]{1,80}$/.test(fid)) return json({ error: "not_found" }, 404);
    const files = getStore({ name: "netball-lab-files", consistency: "strong" });
    if (req.method === "GET" && /^\d{1,4}$/.test(n || "")) {
      const buf = await files.get(fid + "/" + n, { type: "arrayBuffer" });
      if (!buf) return json({ error: "not_found" }, 404);
      return new Response(buf, { headers: { "content-type": "application/octet-stream", "cache-control": "public, max-age=31536000, immutable" } });
    }
    if (!isAdmin) return json({ error: "unauthorised" }, 401);
    if (req.method === "PUT" && /^\d{1,4}$/.test(n || "")) {
      const buf = await req.arrayBuffer();
      if (!buf.byteLength) return json({ error: "bad_request" }, 400);
      if (buf.byteLength > 3.5 * 1024 * 1024) return json({ error: "too_large" }, 413);
      await files.set(fid + "/" + n, buf);
      return json({ ok: true });
    }
    if (req.method === "DELETE" && !n) {
      const { blobs } = await files.list({ prefix: fid + "/" });
      await Promise.all(blobs.map(b => files.delete(b.key)));
      return json({ ok: true });
    }
    return json({ error: "method_not_allowed" }, 405);
  }

  const [col, id] = parts;
  if (!COLS.includes(col) || !id || !/^[\w-]{1,80}$/.test(id)) return json({ error: "not_found" }, 404);
  if (!isAdmin) return json({ error: "unauthorised" }, 401);

  if (req.method === "PUT") {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "bad_request" }, 400);
    delete body.id;
    if (JSON.stringify(body).length > 200000) return json({ error: "too_large" }, 413);
    await store.setJSON(col + "/" + id, body);
    return json({ ok: true });
  }
  if (req.method === "DELETE") {
    await store.delete(col + "/" + id);
    return json({ ok: true });
  }
  return json({ error: "method_not_allowed" }, 405);
};

export const config = { path: "/api/*" };
