// Netball Lab data API: anyone can read plans and athletes; only someone with the admin password can change them.
// Set the password in Netlify: Site configuration > Environment variables > ADMIN_PASSWORD.
import { getStore } from "@netlify/blobs";

const COLS = ["plans", "athletes"];
const json = (d, status = 200) => new Response(JSON.stringify(d), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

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
