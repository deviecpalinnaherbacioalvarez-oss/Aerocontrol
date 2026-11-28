// Puntos 7 y 8: cabeceras de seguridad (OWASP ZAP), CSRF, HTTPS y cifrado de credenciales desde el front-end.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";
import selfsigned from "selfsigned";
import { createRequestHandler } from "../server-mysql.mjs";
import { createInMemoryPool } from "./helpers/memory-pool.mjs";

const PASSWORD = "AeroControl1!";

/** Levanta el servidor real (server-mysql.mjs) en un puerto libre, con la base simulada en memoria. */
async function startServer(options = {}) {
  const pool = createInMemoryPool();
  const server = createServer(createRequestHandler(pool, options));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { pool, server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

/** Extrae el valor de una cookie de la cabecera Set-Cookie. */
function cookieValue(setCookie, name) {
  const list = Array.isArray(setCookie) ? setCookie : [setCookie];
  const found = list.find(item => item && item.startsWith(`${name}=`));
  return found ? found.split(";")[0].slice(name.length + 1) : "";
}

/** Encrypts a password exactly like public/js/app.js does in the browser (Web Crypto RSA-OAEP SHA-256). */
async function encryptLikeBrowser(baseUrl, secret, { nonceOverride } = {}) {
  const challenge = await (await fetch(`${baseUrl}/api/auth/crypto-challenge`)).json();
  const key = await webcrypto.subtle.importKey("spki", Buffer.from(challenge.publicKey, "base64"), { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
  const nonce = nonceOverride ?? challenge.nonce;
  const cipher = await webcrypto.subtle.encrypt({ name: "RSA-OAEP" }, key, new TextEncoder().encode(JSON.stringify({ p: secret, n: nonce, t: Date.now() })));
  return { keyId: challenge.keyId, nonce: challenge.nonce, data: Buffer.from(cipher).toString("base64") };
}

/** Envía un POST con JSON y devuelve estado, cabeceras y cuerpo. */
async function postJson(baseUrl, path, body, headers = {}) {
  const res = await fetch(`${baseUrl}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: res.status, headers: res.headers, body: await res.json().catch(() => null) };
}

// Cada respuesta debe traer las cabeceras que exige OWASP ZAP; HSTS solo se envía por HTTPS.
test("Punto 7: cabeceras de seguridad en HTML y API, CSP sin unsafe-inline y cookie CSRF", async t => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());

  for (const path of ["/", "/torre_control_simulador.html", "/api/auth/me", "/api/vuelos", "/no-existe.js"]) {
    const res = await fetch(`${baseUrl}${path}`);
    const csp = res.headers.get("content-security-policy");
    assert.ok(csp, `CSP ausente en ${path}`);
    assert.equal(csp.includes("unsafe-inline"), false, "CSP no debe permitir unsafe-inline");
    assert.equal(csp.includes("unsafe-eval"), false);
    assert.match(csp, /frame-ancestors 'self'/);
    assert.match(csp, /form-action 'self'/);
    assert.equal(res.headers.get("x-frame-options"), "SAMEORIGIN");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.ok(res.headers.get("referrer-policy"));
    assert.ok(res.headers.get("permissions-policy"));
    assert.equal(res.headers.get("strict-transport-security"), null, "HSTS solo se envía por HTTPS");
    assert.equal(res.headers.get("x-powered-by"), null);
  }

  const home = await fetch(`${baseUrl}/`);
  assert.equal(home.headers.get("cache-control"), "no-store");
  const csrfCookie = home.headers.getSetCookie().find(item => item.startsWith("aerocontrol_csrf="));
  assert.ok(csrfCookie, "La página entrega el token CSRF");
  assert.match(csrfCookie, /SameSite=Strict/);
});

// Con la CSP estricta, cualquier script, estilo o manejador en línea dejaría de funcionar.
test("Punto 7: el HTML no contiene scripts ni estilos en línea (compatible con la CSP estricta)", () => {
  for (const file of ["public/index.html", "public/torre_control_simulador.html"]) {
    const html = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, `${file} tiene <script> en línea`);
    assert.equal(/<style[\s>]/i.test(html), false, `${file} tiene <style> en línea`);
    assert.equal(/\sstyle\s*=/i.test(html), false, `${file} tiene atributos style`);
    assert.equal(/\son[a-z]+\s*=/i.test(html), false, `${file} tiene manejadores on* en línea`);
  }
  const appJs = readFileSync(new URL("../public/js/app.js", import.meta.url), "utf8");
  assert.equal(/\sstyle="/.test(appJs), false, "app.js no debe generar atributos style en innerHTML");
});

// Una petición del navegador sin el token CSRF, o desde otro sitio, recibe 403.
test("Punto 7: CSRF double-submit bloquea peticiones de navegador sin token o de otro origen", async t => {
  const { server, baseUrl } = await startServer();
  t.after(() => server.close());
  const host = new URL(baseUrl).host;

  const home = await fetch(`${baseUrl}/`);
  const token = cookieValue(home.headers.getSetCookie(), "aerocontrol_csrf");
  assert.ok(token.length >= 32);

  const noToken = await postJson(baseUrl, "/api/auth/login", { dni: "12345678", password: PASSWORD }, { Origin: `http://${host}`, Cookie: `aerocontrol_csrf=${token}` });
  assert.equal(noToken.status, 403, "Sin cabecera X-CSRF-Token se rechaza");

  const wrongToken = await postJson(baseUrl, "/api/auth/login", { dni: "12345678", password: PASSWORD }, { Origin: `http://${host}`, Cookie: `aerocontrol_csrf=${token}`, "X-CSRF-Token": "otro" });
  assert.equal(wrongToken.status, 403);

  const crossSite = await postJson(baseUrl, "/api/auth/login", { dni: "12345678", password: PASSWORD }, { "Sec-Fetch-Site": "cross-site", Cookie: `aerocontrol_csrf=${token}`, "X-CSRF-Token": token });
  assert.equal(crossSite.status, 403, "Sec-Fetch-Site cross-site se bloquea");

  const evilOrigin = await postJson(baseUrl, "/api/auth/login", { dni: "12345678", password: PASSWORD }, { Origin: "https://atacante.example", Cookie: `aerocontrol_csrf=${token}`, "X-CSRF-Token": token });
  assert.equal(evilOrigin.status, 403, "Origen distinto se bloquea");

  const ok = await postJson(baseUrl, "/api/auth/login", { dni: "12345678", password: PASSWORD }, { Origin: `http://${host}`, "Sec-Fetch-Site": "same-origin", Cookie: `aerocontrol_csrf=${token}`, "X-CSRF-Token": token });
  assert.equal(ok.status, 200, "Mismo origen con token válido inicia sesión");
});

// El login acepta la contraseña cifrada y rechaza un nonce reutilizado o un sobre alterado.
test("Punto 8: login con contraseña cifrada RSA-OAEP, anti-replay y manipulación", async t => {
  const { pool, server, baseUrl } = await startServer();
  t.after(() => server.close());

  const challenge = await (await fetch(`${baseUrl}/api/auth/crypto-challenge`)).json();
  assert.equal(challenge.algorithm, "RSA-OAEP-256");
  assert.ok(challenge.publicKey.length > 300 && challenge.nonce && challenge.keyId);

  const envelope = await encryptLikeBrowser(baseUrl, PASSWORD);
  assert.equal(envelope.data.includes(PASSWORD), false);
  const login = await postJson(baseUrl, "/api/auth/login", { dni: "12345678", passwordEnc: envelope });
  assert.equal(login.status, 200, "La contraseña cifrada se valida en el servidor");
  assert.equal(login.body.user.dni, "12345678");

  const replay = await postJson(baseUrl, "/api/auth/login", { dni: "12345678", passwordEnc: envelope });
  assert.equal(replay.status, 401, "Reenviar el mismo sobre cifrado (replay) no da acceso");

  const tampered = await encryptLikeBrowser(baseUrl, PASSWORD);
  tampered.data = Buffer.from("manipulado").toString("base64");
  assert.equal((await postJson(baseUrl, "/api/auth/login", { dni: "12345678", passwordEnc: tampered })).status, 401);

  const wrongNonce = await encryptLikeBrowser(baseUrl, PASSWORD, { nonceOverride: "nonce-falso" });
  assert.equal((await postJson(baseUrl, "/api/auth/login", { dni: "12345678", passwordEnc: wrongNonce })).status, 401, "El nonce cifrado debe coincidir");

  assert.ok(pool.db.intentos_login.length > 0, "Los sobres inválidos cuentan como intentos fallidos");
});

// Reproduce el fuzzer de ZAP: 4 intentos fallidos devuelven 401 y el quinto bloquea con 429.
test("Punto 8 + límite de intentos: con cifrado obligatorio el fuzzing termina en 401 x4 y 429", async t => {
  const { server, baseUrl } = await startServer({ requireEncryptedCredentials: true });
  t.after(() => server.close());

  const statuses = [];
  for (const guess of ["123456", "password", "admin", "aerocontrol", "Qwerty123!", "AeroControl1!"]) {
    statuses.push((await postJson(baseUrl, "/api/auth/login", { dni: "34567890", password: guess })).status);
  }
  assert.deepEqual(statuses, [401, 401, 401, 401, 429, 429], "Texto plano rechazado y bloqueo al 5.º intento");

  const encrypted = await postJson(baseUrl, "/api/auth/login", { dni: "23456789", passwordEnc: await encryptLikeBrowser(baseUrl, PASSWORD) });
  assert.equal(encrypted.status, 200, "Con sobre cifrado válido el acceso funciona");
});

// Con REQUIRE_ENCRYPTED_CREDENTIALS=1 se rechaza cualquier contraseña en texto plano.
test("Punto 8: registro y cambio de clave aceptan solo la contraseña cifrada cuando es obligatorio", async t => {
  const { pool, server, baseUrl } = await startServer({ requireEncryptedCredentials: true });
  t.after(() => server.close());

  const user = { nombre: "Lucia", apellido: "Rampa", dni: "78901234", celular: "987650000", correo: "lucia@aerocontrol.local", area: "Plataforma" };
  const plain = await postJson(baseUrl, "/api/auth/register", { ...user, password: "ClaveSegura#2026" });
  assert.equal(plain.status, 400, "Registro con contraseña en texto plano rechazado");

  const created = await postJson(baseUrl, "/api/auth/register", { ...user, passwordEnc: await encryptLikeBrowser(baseUrl, "ClaveSegura#2026") });
  assert.equal(created.status, 201);
  assert.ok(pool.db.usuarios.find(row => row.dni === "78901234").password_hash.startsWith("scrypt$"));

  const login = await postJson(baseUrl, "/api/auth/login", { dni: "78901234", passwordEnc: await encryptLikeBrowser(baseUrl, "ClaveSegura#2026") });
  assert.equal(login.status, 200);
});

// Con un certificado autofirmado: la cookie de sesión lleva Secure y la respuesta incluye HSTS.
test("Punto 8: sobre HTTPS la cookie de sesión lleva Secure y se envía HSTS", async t => {
  const pems = selfsigned.generate([{ name: "commonName", value: "localhost" }], {
    days: 1, keySize: 2048, algorithm: "sha256",
    extensions: [{ name: "subjectAltName", altNames: [{ type: 2, value: "localhost" }, { type: 7, ip: "127.0.0.1" }] }]
  });
  const server = createHttpsServer({ key: pems.private, cert: pems.cert }, createRequestHandler(createInMemoryPool()));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  const body = JSON.stringify({ dni: "12345678", password: PASSWORD });
  const res = await new Promise((resolve, reject) => {
    const req = httpsRequest({
      host: "127.0.0.1", port: server.address().port, path: "/api/auth/login", method: "POST", ca: pems.cert, servername: "localhost",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }
    }, response => {
      response.resume();
      response.on("end", () => resolve(response));
    });
    req.on("error", reject);
    req.end(body);
  });

  assert.equal(res.statusCode, 200);
  assert.match(res.headers["strict-transport-security"], /max-age=31536000/);
  assert.match(res.headers["content-security-policy"], /upgrade-insecure-requests/);
  const session = res.headers["set-cookie"].find(item => item.startsWith("aerocontrol_session="));
  assert.match(session, /; Secure/);
  assert.match(session, /HttpOnly/);
});
