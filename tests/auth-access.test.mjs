import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { createRequestHandler } from "../server-mysql.mjs";
import { createInMemoryPool } from "./helpers/memory-pool.mjs";
import { hashPassword, hashSessionToken, legacyHashPassword } from "../lib/access-control.mjs";

/** Petición a la API con la cookie de sesión indicada; devuelve estado, cabeceras y cuerpo. */
async function apiFetch(baseUrl, path, { method = "GET", cookie = "", body } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const setCookieHeader = res.headers.get("set-cookie");
  const nextCookie = setCookieHeader ? setCookieHeader.split(";")[0] : cookie;
  const parsed = await res.json().catch(() => null);
  return { status: res.status, headers: res.headers, setCookieHeader, cookie: nextCookie, body: parsed };
}

/** Inicia sesión con un usuario de prueba y devuelve su cookie de sesión. */
async function loginAs(baseUrl, dni, password = "AeroControl1!") {
  const res = await apiFetch(baseUrl, "/api/auth/login", { method: "POST", body: { dni, password } });
  assert.equal(res.status, 200, `Expected 200 login for ${dni}, got ${res.status}`);
  return res;
}

// Sin sesión, las rutas protegidas responden 401 y /api/auth/me devuelve user: null.
test("Point 6 Auth & Access Control: unauthenticated routes return 401 and public /me returns null", async t => {
  const pool = createInMemoryPool();
  const server = createServer(createRequestHandler(pool));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const me = await apiFetch(baseUrl, "/api/auth/me");
  assert.equal(me.status, 200);
  assert.equal(me.body.user, null);

  const protectedGets = [
    "/api/vuelos",
    "/api/incidencias",
    "/api/recursos",
    "/api/reportes",
    "/api/solicitudes",
    "/api/role-tools",
    "/api/metricas",
    "/api/bitacora",
    "/api/usuarios"
  ];
  for (const route of protectedGets) {
    const res = await apiFetch(baseUrl, route);
    assert.equal(res.status, 401, `Expected 401 without session on ${route}`);
  }
});

// El auto-registro siempre crea un Operador, aunque el cliente pida otro rol o un área privilegiada.
test("Point 6 Privilege Escalation: self-registration forces Operador and blocks privileged areas", async t => {
  const pool = createInMemoryPool();
  const server = createServer(createRequestHandler(pool));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const badArea = await apiFetch(baseUrl, "/api/auth/register", {
    method: "POST",
    body: {
      nombre: "Atacante",
      apellido: "Prueba",
      dni: "77778888",
      celular: "911223344",
      correo: "atacante@test.local",
      rol: "Administrador",
      area: "Gerencia CORPAC",
      password: "PasswordSegura1!"
    }
  });
  assert.equal(badArea.status, 400);

  const reg = await apiFetch(baseUrl, "/api/auth/register", {
    method: "POST",
    body: {
      nombre: "Nuevo",
      apellido: "Operario",
      dni: "77778889",
      celular: "911223345",
      correo: "nuevo@test.local",
      rol: "Administrador",
      area: "Plataforma",
      password: "PasswordSegura1!"
    }
  });
  assert.equal(reg.status, 201);
  assert.equal(reg.body.user.rol, "Operador");
  assert.equal(reg.body.user.area, "Plataforma");
});

test("Point 6 Authentication Hardening: persistent hashed sessions, legacy migration, lockout, logout, and immediate disable revocation", async t => {
  const pool = createInMemoryPool();
  const serverA = createServer(createRequestHandler(pool));
  await new Promise(resolve => serverA.listen(0, "127.0.0.1", resolve));
  const baseUrlA = `http://127.0.0.1:${serverA.address().port}`;

  // Legacy SHA-256 user logs in cleanly and gets upgraded to scrypt
  const legacyLogin = await loginAs(baseUrlA, "67890123");
  assert.ok(legacyLogin.setCookieHeader.includes("HttpOnly"));
  assert.ok(legacyLogin.setCookieHeader.includes("SameSite=Lax"));
  assert.equal(legacyLogin.setCookieHeader.includes("Secure"), false, "Over plain HTTP the Secure flag is not set (it is added automatically over HTTPS, see transport-security.test.mjs)");
  assert.equal(pool.db.usuarios.find(u => u.dni === "67890123").password_hash.startsWith("scrypt$"), true);

  // Stored session uses SHA-256 hash, never plaintext token
  const rawToken = decodeURIComponent(legacyLogin.cookie.split("=")[1]);
  assert.equal(pool.db.sesiones.length, 1);
  assert.equal(pool.db.sesiones[0].token_hash, hashSessionToken(rawToken));
  assert.notEqual(pool.db.sesiones[0].token_hash, rawToken);

  // Simulate server restart: new handler on existing DB retains session
  await new Promise(resolve => serverA.close(resolve));
  const serverB = createServer(createRequestHandler(pool));
  await new Promise(resolve => serverB.listen(0, "127.0.0.1", resolve));
  t.after(() => serverB.close());
  const baseUrlB = `http://127.0.0.1:${serverB.address().port}`;

  const resumed = await apiFetch(baseUrlB, "/api/auth/me", { cookie: legacyLogin.cookie });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.user.dni, "67890123");

  // Disabling user immediately invalidates active session
  const adminLogin = await loginAs(baseUrlB, "12345678");
  const disableRes = await apiFetch(baseUrlB, "/api/usuarios/6", {
    method: "PATCH",
    cookie: adminLogin.cookie,
    body: {
      nombre: "Legacy",
      apellido: "Migrado",
      celular: "987654326",
      correo: "legacy@aerocontrol.local",
      rol: "Operador",
      area: "Plataforma",
      habilitado: false
    }
  });
  assert.equal(disableRes.status, 200);
  const kickedOut = await apiFetch(baseUrlB, "/api/vuelos", { cookie: legacyLogin.cookie });
  assert.equal(kickedOut.status, 401);

  // Password change rotates session token and revokes prior session
  const opLogin = await loginAs(baseUrlB, "23456789");
  const profileChange = await apiFetch(baseUrlB, "/api/auth/profile", {
    method: "PATCH",
    cookie: opLogin.cookie,
    body: {
      nombre: "Carlos",
      apellido: "Operador",
      celular: "987654322",
      correo: "operador@aerocontrol.local",
      area: "Plataforma",
      password: "NuevaClaveSegura1!"
    }
  });
  assert.equal(profileChange.status, 200);
  assert.notEqual(profileChange.cookie, opLogin.cookie);
  assert.equal((await apiFetch(baseUrlB, "/api/vuelos", { cookie: opLogin.cookie })).status, 401);
  assert.equal((await apiFetch(baseUrlB, "/api/vuelos", { cookie: profileChange.cookie })).status, 200);

  // Logout clears DB session
  await apiFetch(baseUrlB, "/api/auth/logout", { method: "POST", cookie: profileChange.cookie });
  assert.equal((await apiFetch(baseUrlB, "/api/vuelos", { cookie: profileChange.cookie })).status, 401);

  // Expired session in DB is rejected and deleted
  const expiredTokenCheck = await loginAs(baseUrlB, "56789012");
  const expiredRawToken = decodeURIComponent(expiredTokenCheck.cookie.split("=")[1]);
  const storedExpired = pool.db.sesiones.find(s => s.token_hash === hashSessionToken(expiredRawToken));
  assert.ok(storedExpired);
  storedExpired.expira_en = Date.now() - 5000;
  assert.equal((await apiFetch(baseUrlB, "/api/vuelos", { cookie: expiredTokenCheck.cookie })).status, 401);
  assert.equal(pool.db.sesiones.some(s => s.token_hash === hashSessionToken(expiredRawToken)), false);

  // Session fixation defense: logging in while holding prior cookie invalidates old token and rotates to a new one
  const initialSession = await loginAs(baseUrlB, "12345678");
  const rotatedSession = await apiFetch(baseUrlB, "/api/auth/login", {
    method: "POST",
    cookie: initialSession.cookie,
    body: { dni: "12345678", password: "AeroControl1!" }
  });
  assert.equal(rotatedSession.status, 200);
  assert.notEqual(rotatedSession.cookie, initialSession.cookie);
  assert.equal((await apiFetch(baseUrlB, "/api/vuelos", { cookie: initialSession.cookie })).status, 401);
  assert.equal((await apiFetch(baseUrlB, "/api/vuelos", { cookie: rotatedSession.cookie })).status, 200);

  // Cross-IP brute force lockout against one DNI (5 failures across different remoteAddress IPs -> 429)
  const handler = createRequestHandler(pool);
  for (let i = 0; i < 4; i++) {
    const req = new Readable({ read() { this.push(JSON.stringify({ dni: "34567890", password: "WrongPassword1!" })); this.push(null); } });
    req.method = "POST";
    req.url = "/api/auth/login";
    req.headers = { host: "127.0.0.1", "content-type": "application/json" };
    req.socket = { remoteAddress: `10.0.0.${i + 10}` };
    const status = await new Promise(resolve => {
      const res = {
        headers: {},
        setHeader(k, v) { this.headers[k] = v; },
        writeHead(s) { this.statusCode = s; },
        end() { resolve(this.statusCode); }
      };
      handler(req, res);
    });
    assert.equal(status, 401);
  }
  const fifthFromNewIp = await apiFetch(baseUrlB, "/api/auth/login", { method: "POST", body: { dni: "34567890", password: "WrongPassword1!" } });
  assert.equal(fifthFromNewIp.status, 429);

  // Brute force lockout (5 failures -> 429 + bitacora)
  for (let i = 0; i < 4; i++) {
    const attempt = await apiFetch(baseUrlB, "/api/auth/login", { method: "POST", body: { dni: "23456789", password: "WrongPassword1!" } });
    assert.equal(attempt.status, 401);
  }
  const locked = await apiFetch(baseUrlB, "/api/auth/login", { method: "POST", body: { dni: "23456789", password: "WrongPassword1!" } });
  assert.equal(locked.status, 429);
  assert.ok(locked.headers.get("retry-after"));
  assert.equal(pool.db.bitacora[0].accion, "LOGIN_BLOQUEADO");
});

// Matriz de permisos: cada perfil recibe 403 en lo que no le corresponde y no puede suplantar otro rol.
test("Point 6 RBAC Matrix & Self-Profile Guard: enforces 403 across roles and prevents spoofing", async t => {
  const pool = createInMemoryPool();
  const server = createServer(createRequestHandler(pool));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const op = await loginAs(baseUrl, "23456789");
  const sup = await loginAs(baseUrl, "34567890");
  const torre = await loginAs(baseUrl, "45678901");
  const gerencia = await loginAs(baseUrl, "56789012");
  const admin = await loginAs(baseUrl, "12345678");

  // Operador RBAC
  assert.equal((await apiFetch(baseUrl, "/api/usuarios", { cookie: op.cookie })).status, 403);
  assert.equal((await apiFetch(baseUrl, "/api/bitacora", { cookie: op.cookie })).status, 403);
  assert.equal((await apiFetch(baseUrl, "/api/reportes", { cookie: op.cookie })).status, 403);
  assert.equal((await apiFetch(baseUrl, "/api/role-tools", { method: "POST", cookie: op.cookie, body: { actor: "administrador", tipo: "AUDIT", detalle: "spoof" } })).status, 403);
  assert.equal((await apiFetch(baseUrl, "/api/auth/profile", { method: "PATCH", cookie: op.cookie, body: { nombre: "Carlos", apellido: "Operador", celular: "987654322", correo: "operador@aerocontrol.local", area: "Gerencia CORPAC" } })).status, 403);
  assert.equal((await apiFetch(baseUrl, "/api/incidencias", { method: "POST", cookie: op.cookie, body: { tipo: "Rampa", prioridad: "Alta", descripcion: "Ok" } })).status, 201);

  // Supervisor RBAC
  assert.equal((await apiFetch(baseUrl, "/api/usuarios", { cookie: sup.cookie })).status, 403);
  assert.equal((await apiFetch(baseUrl, "/api/vuelos", { method: "POST", cookie: sup.cookie, body: { codigo: "SUP100", ruta: "LIM", hora: "12:00", puerta: "A1", estado: "Programado", tipo: "Salida" } })).status, 403);
  assert.equal((await apiFetch(baseUrl, "/api/recursos/1", { method: "PATCH", cookie: sup.cookie, body: { estado: "Mantenimiento" } })).status, 200);
  assert.equal((await apiFetch(baseUrl, "/api/bitacora", { cookie: sup.cookie })).status, 200);

  // Torre RBAC (can approve flights via POST /api/vuelos & change flight status, cannot manage users/reports/resources)
  assert.equal((await apiFetch(baseUrl, "/api/usuarios", { cookie: torre.cookie })).status, 403);
  assert.equal((await apiFetch(baseUrl, "/api/reportes", { method: "POST", cookie: torre.cookie, body: { tipo: "T", titulo: "X", contenido: "Y" } })).status, 403);
  assert.equal((await apiFetch(baseUrl, "/api/recursos/1", { method: "PATCH", cookie: torre.cookie, body: { estado: "Cerrada" } })).status, 403);
  assert.equal((await apiFetch(baseUrl, "/api/vuelos/1", { method: "PATCH", cookie: torre.cookie, body: { estado: "En hora" } })).status, 200);
  assert.equal((await apiFetch(baseUrl, "/api/vuelos", { method: "POST", cookie: torre.cookie, body: { codigo: "TOR999", ruta: "Lima - Cusco", hora: "19:00", puerta: "A-02", estado: "Programado", tipo: "Llegada" } })).status, 201);

  // Gerencia RBAC (cannot escalate area to Sistemas, cannot create flights, can manage reports)
  assert.equal((await apiFetch(baseUrl, "/api/usuarios", { cookie: gerencia.cookie })).status, 403);
  assert.equal((await apiFetch(baseUrl, "/api/auth/profile", { method: "PATCH", cookie: gerencia.cookie, body: { nombre: "Rosa", apellido: "CORPAC", celular: "987654325", correo: "gerencia@aerocontrol.local", area: "Sistemas" } })).status, 403);
  assert.equal((await apiFetch(baseUrl, "/api/reportes", { method: "POST", cookie: gerencia.cookie, body: { tipo: "Regulatorio", titulo: "DGAC", contenido: "Resumen" } })).status, 201);

  // Admin can manage users and cannot disable or demote self
  assert.equal((await apiFetch(baseUrl, "/api/usuarios", { cookie: admin.cookie })).status, 200);
  assert.equal((await apiFetch(baseUrl, "/api/usuarios/1", { method: "PATCH", cookie: admin.cookie, body: { nombre: "Admin", apellido: "AeroControl", celular: "987654321", correo: "admin@aerocontrol.local", rol: "Operador", area: "Sistemas", habilitado: true } })).status, 400);
});
