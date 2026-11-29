const MAX_DEVICES = 3;
const TOKEN_TTL_SECONDS = 15 * 60;
const PASSWORD_ITERATIONS = 120000;
const encoder = new TextEncoder();

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: corsHeaders({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
  });
}
function corsHeaders(extra = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Authorization,Content-Type",
    ...extra
  };
}
function b64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function fromB64url(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}
function randomId() {
  return crypto.randomUUID();
}
async function passwordHash(password, saltBytes) {
  const material = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: saltBytes, iterations: PASSWORD_ITERATIONS, hash: "SHA-256" },
    material, 256
  );
  return b64url(new Uint8Array(bits));
}
async function signToken(payload, secret) {
  const header = b64url(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = b64url(encoder.encode(JSON.stringify(payload)));
  const data = header + "." + body;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return data + "." + b64url(new Uint8Array(signature));
}
async function verifyToken(token, secret) {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const data = parts[0] + "." + parts[1];
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const valid = await crypto.subtle.verify("HMAC", key, fromB64url(parts[2]), encoder.encode(data));
  if (!valid) return null;
  const payload = JSON.parse(new TextDecoder().decode(fromB64url(parts[1])));
  if (!payload.exp || payload.exp <= Math.floor(Date.now() / 1000)) return null;
  return payload;
}
async function issueToken(accountId, deviceId, secret) {
  const now = Math.floor(Date.now() / 1000);
  return signToken({ sub: accountId, did: deviceId, iat: now, exp: now + TOKEN_TTL_SECONDS }, secret);
}
function bearer(request) {
  const value = request.headers.get("Authorization") || "";
  return value.startsWith("Bearer ") ? value.slice(7) : "";
}
async function authenticated(request, env) {
  const payload = await verifyToken(bearer(request), env.TOKEN_SIGNING_SECRET);
  if (!payload?.sub || !payload?.did) return null;
  const device = await env.DB.prepare(
    "SELECT id FROM devices WHERE id = ? AND account_id = ? AND revoked_at IS NULL"
  ).bind(payload.did, payload.sub).first();
  return device ? payload : null;
}
function validEmail(value) {
  return typeof value === "string" && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}
function validPassword(value) {
  return typeof value === "string" && value.length >= 10 && value.length <= 128;
}
function validDeviceId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9-]{16,80}$/.test(value);
}
async function readBody(request) {
  try { return await request.json(); } catch { return null; }
}
async function deviceList(env, accountId) {
  const result = await env.DB.prepare(
    "SELECT id, name, created_at FROM devices WHERE account_id = ? AND revoked_at IS NULL ORDER BY created_at"
  ).bind(accountId).all();
  return result.results || [];
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders() });
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") return new Response("OK", { headers: corsHeaders() });
    if (!env.DB || !env.PLAYLISTS || !env.TOKEN_SIGNING_SECRET) {
      return json({ error: "Server configuration incomplete" }, 503);
    }

    if (url.pathname === "/auth/register" && request.method === "POST") {
      const body = await readBody(request);
      const email = String(body?.email || "").trim().toLowerCase();
      const password = body?.password;
      const deviceId = body?.deviceId;
      const deviceName = String(body?.deviceName || "Android device").slice(0, 80);
      if (!validEmail(email) || !validPassword(password) || !validDeviceId(deviceId)) {
        return json({ error: "Enter a valid email, a password of at least 10 characters, and a valid device ID." }, 400);
      }
      const exists = await env.DB.prepare("SELECT id FROM accounts WHERE email = ?").bind(email).first();
      if (exists) return json({ error: "An account with this email already exists. Sign in instead." }, 409);
      const accountId = randomId();
      const salt = crypto.getRandomValues(new Uint8Array(16));
      const hash = await passwordHash(password, salt);
      const saltText = b64url(salt);
      const now = new Date().toISOString();
      try {
        await env.DB.batch([
          env.DB.prepare("INSERT INTO accounts (id,email,password_salt,password_hash,created_at) VALUES (?,?,?,?,?)")
            .bind(accountId, email, saltText, hash, now),
          env.DB.prepare("INSERT INTO devices (id,account_id,name,created_at) VALUES (?,?,?,?)")
            .bind(deviceId, accountId, deviceName, now)
        ]);
      } catch {
        return json({ error: "Could not create account. Please try again." }, 409);
      }
      return json({ token: await issueToken(accountId, deviceId, env.TOKEN_SIGNING_SECRET), expiresIn: TOKEN_TTL_SECONDS, devices: await deviceList(env, accountId) }, 201);
    }

    if (url.pathname === "/auth/login" && request.method === "POST") {
      const body = await readBody(request);
      const email = String(body?.email || "").trim().toLowerCase();
      const password = body?.password;
      const deviceId = body?.deviceId;
      const deviceName = String(body?.deviceName || "Android device").slice(0, 80);
      if (!validEmail(email) || typeof password !== "string" || !validDeviceId(deviceId)) return json({ error: "Invalid sign-in details." }, 400);
      const account = await env.DB.prepare("SELECT id,password_salt,password_hash FROM accounts WHERE email = ?").bind(email).first();
      if (!account) return json({ error: "Email or password is incorrect." }, 401);
      const actual = await passwordHash(password, fromB64url(account.password_salt));
      if (actual !== account.password_hash) return json({ error: "Email or password is incorrect." }, 401);
      let device = await env.DB.prepare("SELECT id FROM devices WHERE id = ? AND account_id = ? AND revoked_at IS NULL").bind(deviceId, account.id).first();
      if (!device) {
        const active = await env.DB.prepare("SELECT COUNT(*) AS total FROM devices WHERE account_id = ? AND revoked_at IS NULL").bind(account.id).first();
        if ((active?.total || 0) >= MAX_DEVICES) return json({ error: "Device limit reached. Remove a device from Manage Devices before signing in here.", code: "DEVICE_LIMIT", devices: await deviceList(env, account.id) }, 403);
        try {
          await env.DB.prepare("INSERT INTO devices (id,account_id,name,created_at) VALUES (?,?,?,?)")
            .bind(deviceId, account.id, deviceName, new Date().toISOString()).run();
        } catch (error) {
          const active = await env.DB.prepare("SELECT COUNT(*) AS total FROM devices WHERE account_id = ? AND revoked_at IS NULL").bind(account.id).first();
          if ((active?.total || 0) >= MAX_DEVICES || String(error?.message || "").includes("device_limit_reached")) {
            return json({ error: "Device limit reached. Remove a device from Manage Devices before signing in here.", code: "DEVICE_LIMIT", devices: await deviceList(env, account.id) }, 403);
          }
          return json({ error: "Could not register this device. Please try again." }, 409);
        }
      } else {
        await env.DB.prepare("UPDATE devices SET name = ?, last_seen_at = ? WHERE id = ?")
          .bind(deviceName, new Date().toISOString(), deviceId).run();
      }
      return json({ token: await issueToken(account.id, deviceId, env.TOKEN_SIGNING_SECRET), expiresIn: TOKEN_TTL_SECONDS, devices: await deviceList(env, account.id) });
    }

    if (url.pathname === "/auth/refresh" && request.method === "POST") {
      const auth = await authenticated(request, env);
      if (!auth) return json({ error: "Session expired. Sign in again." }, 401);
      return json({ token: await issueToken(auth.sub, auth.did, env.TOKEN_SIGNING_SECRET), expiresIn: TOKEN_TTL_SECONDS });
    }

    if (url.pathname === "/devices" && request.method === "GET") {
      const auth = await authenticated(request, env);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      return json({ devices: await deviceList(env, auth.sub), maxDevices: MAX_DEVICES });
    }

    if (url.pathname.startsWith("/devices/") && request.method === "DELETE") {
      const auth = await authenticated(request, env);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      const targetId = decodeURIComponent(url.pathname.slice("/devices/".length));
      if (!targetId || targetId === auth.did) return json({ error: "You cannot remove the device currently in use." }, 400);
      const result = await env.DB.prepare(
        "UPDATE devices SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL"
      ).bind(new Date().toISOString(), targetId, auth.sub).run();
      if (!result.meta?.changes) return json({ error: "Device not found." }, 404);
      return json({ devices: await deviceList(env, auth.sub), maxDevices: MAX_DEVICES });
    }

    if (url.pathname === "/playlist" && request.method === "GET") {
      const auth = await authenticated(request, env);
      if (!auth) return json({ error: "Unauthorized" }, 401);
      const object = await env.PLAYLISTS.get("playlist.m3u");
      if (!object) return new Response("Playlist not uploaded", { status: 404, headers: corsHeaders({ "Cache-Control": "no-store" }) });
      const headers = corsHeaders({
        "Content-Type": "audio/x-mpegurl; charset=utf-8",
        "Cache-Control": "no-store, no-cache, must-revalidate",
        "X-Content-Type-Options": "nosniff"
      });
      object.writeHttpMetadata(headers);
      headers.set("Cache-Control", "no-store, no-cache, must-revalidate");
      return new Response(object.body, { headers });
    }

    return json({ error: "Not found" }, 404);
  }
};
