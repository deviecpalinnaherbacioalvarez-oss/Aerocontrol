// Servidor de la versión anterior con SQLite (npm start). Sirve para revisar vuelos, incidencias
// y recursos sin instalar MySQL, pero NO tiene inicio de sesión, control de acceso, CSRF ni HTTPS.
// La versión que se despliega en producción es server-mysql.mjs (npm run start:mysql / start:prod).
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync, mkdirSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const root = fileURLToPath(new URL(".", import.meta.url));
const publicDir = join(root, "public");
const dataDir = join(root, "data");
mkdirSync(dataDir, { recursive: true });

// Base SQLite en data/aerocontrol.db, con claves foráneas activadas. Las tablas se crean si no existen.
const db = new DatabaseSync(join(dataDir, "aerocontrol.db"));
db.exec("PRAGMA foreign_keys = ON");
db.exec(`
  CREATE TABLE IF NOT EXISTS vuelos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    codigo TEXT NOT NULL UNIQUE,
    ruta TEXT NOT NULL,
    hora TEXT NOT NULL,
    puerta TEXT NOT NULL,
    estado TEXT NOT NULL CHECK (estado IN ('Programado','Embarcando','En hora','Retrasado','Finalizado')),
    tipo TEXT NOT NULL CHECK (tipo IN ('Salida','Llegada','Tránsito')),
    creado_en TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS incidencias (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    codigo TEXT NOT NULL UNIQUE,
    tipo TEXT NOT NULL,
    prioridad TEXT NOT NULL CHECK (prioridad IN ('Alta','Media','Baja')),
    descripcion TEXT NOT NULL,
    estado TEXT NOT NULL DEFAULT 'Abierta',
    vuelo_id INTEGER,
    creado_en TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (vuelo_id) REFERENCES vuelos(id)
  );

  CREATE TABLE IF NOT EXISTS recursos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tipo TEXT NOT NULL,
    codigo TEXT NOT NULL UNIQUE,
    estado TEXT NOT NULL,
    detalle TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bitacora (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    accion TEXT NOT NULL,
    detalle TEXT NOT NULL,
    fecha_hora TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

// Datos de demostración: solo se insertan cuando la base está vacía.
const seedCount = db.prepare("SELECT COUNT(*) AS total FROM vuelos").get().total;
if (seedCount === 0) {
  const insertFlight = db.prepare("INSERT INTO vuelos (codigo, ruta, hora, puerta, estado, tipo) VALUES (?, ?, ?, ?, ?, ?)");
  [
    ["IBE3421", "Madrid (MAD)", "15:10", "C-12", "En hora", "Llegada"],
    ["AVA240", "Bogotá (BOG)", "15:45", "A-04", "Embarcando", "Salida"],
    ["AAL982", "Miami (MIA)", "16:00", "B-02", "Retrasado", "Salida"],
    ["LAT4412", "Santiago (SCL)", "16:20", "C-08", "Programado", "Salida"],
    ["SKY119", "Cusco (CUZ)", "17:05", "A-09", "En hora", "Llegada"]
  ].forEach(row => insertFlight.run(...row));

  const insertResource = db.prepare("INSERT INTO recursos (tipo, codigo, estado, detalle) VALUES (?, ?, ?, ?)");
  [
    ["Pista", "Pista 01", "Disponible", "Habilitada para llegadas y salidas"],
    ["Pista", "Pista 02", "En observación", "Posible restricción meteorológica"],
    ["Puerta", "A-04", "Embarque", "Asignada al vuelo AVA240"],
    ["Puerta", "B-02", "Retrasado", "Asignada al vuelo AAL982"]
  ].forEach(row => insertResource.run(...row));

  const flightId = db.prepare("SELECT id FROM vuelos WHERE codigo = 'AAL982'").get().id;
  db.prepare("INSERT INTO incidencias (codigo, tipo, prioridad, descripcion, vuelo_id) VALUES (?, ?, ?, ?, ?)")
    .run("INC-001", "Operación", "Alta", "Retraso por condiciones meteorológicas", flightId);
  db.prepare("INSERT INTO bitacora (accion, detalle) VALUES (?, ?)").run("INICIALIZACION", "Base de datos creada con datos de demostración");
}

// Cabeceras de la API (JSON sin caché) y tipos MIME de los archivos estáticos.
const jsonHeaders = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
const mime = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml" };

/** Envía una respuesta JSON con el código de estado indicado. */
function sendJson(res, status, body) {
  res.writeHead(status, jsonHeaders);
  res.end(JSON.stringify(body));
}

/** Lee el cuerpo JSON de la petición, con un límite de 1 MB. */
async function readJson(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw new Error("Solicitud demasiado grande");
  }
  return raw ? JSON.parse(raw) : {};
}

/**
 * Valida que el vuelo tenga todos los campos y un código de 3 a 12 caracteres.
 * Es la misma regla que aplica server-mysql.mjs.
 */
function validateFlight(data) {
  const required = ["codigo", "ruta", "hora", "puerta", "estado", "tipo"];
  const missing = required.filter(key => !String(data[key] ?? "").trim());
  if (missing.length) return `Faltan campos: ${missing.join(", ")}`;
  if (!/^[A-Z0-9-]{3,12}$/i.test(data.codigo)) return "Código de vuelo inválido";
  return null;
}

/**
 * Rutas de la API REST. Todas las consultas usan sentencias preparadas (?) para evitar inyección
 * SQL, y cada cambio queda registrado en la bitácora.
 */
async function api(req, res, url) {
  if (req.method === "GET" && url.pathname === "/api/vuelos") {
    return sendJson(res, 200, db.prepare("SELECT * FROM vuelos ORDER BY hora, codigo").all());
  }

  if (req.method === "POST" && url.pathname === "/api/vuelos") {
    const data = await readJson(req);
    const error = validateFlight(data);
    if (error) return sendJson(res, 400, { error });
    try {
      const result = db.prepare("INSERT INTO vuelos (codigo, ruta, hora, puerta, estado, tipo) VALUES (?, ?, ?, ?, ?, ?)")
        .run(data.codigo.toUpperCase(), data.ruta, data.hora, data.puerta.toUpperCase(), data.estado, data.tipo);
      db.prepare("INSERT INTO bitacora (accion, detalle) VALUES (?, ?)").run("CREAR_VUELO", `Vuelo ${data.codigo.toUpperCase()} registrado`);
      return sendJson(res, 201, db.prepare("SELECT * FROM vuelos WHERE id = ?").get(result.lastInsertRowid));
    } catch (error) {
      return sendJson(res, 409, { error: error.message.includes("UNIQUE") ? "El código de vuelo ya existe" : "No se pudo registrar el vuelo" });
    }
  }

  // Cambio de estado de un vuelo: solo se aceptan los estados del CHECK de la tabla.
  const flightMatch = url.pathname.match(/^\/api\/vuelos\/(\d+)$/);
  if (req.method === "PATCH" && flightMatch) {
    const data = await readJson(req);
    const allowed = ["Programado", "Embarcando", "En hora", "Retrasado", "Finalizado"];
    if (!allowed.includes(data.estado)) return sendJson(res, 400, { error: "Estado inválido" });
    const result = db.prepare("UPDATE vuelos SET estado = ? WHERE id = ?").run(data.estado, Number(flightMatch[1]));
    if (!result.changes) return sendJson(res, 404, { error: "Vuelo no encontrado" });
    db.prepare("INSERT INTO bitacora (accion, detalle) VALUES (?, ?)").run("ACTUALIZAR_VUELO", `Vuelo ${flightMatch[1]} cambió a ${data.estado}`);
    return sendJson(res, 200, db.prepare("SELECT * FROM vuelos WHERE id = ?").get(Number(flightMatch[1])));
  }

  if (req.method === "GET" && url.pathname === "/api/incidencias") {
    return sendJson(res, 200, db.prepare(`
      SELECT i.*, v.codigo AS vuelo_codigo
      FROM incidencias i LEFT JOIN vuelos v ON v.id = i.vuelo_id
      ORDER BY i.id DESC
    `).all());
  }

  // Nueva incidencia con código correlativo INC-001, INC-002, ...
  if (req.method === "POST" && url.pathname === "/api/incidencias") {
    const data = await readJson(req);
    if (!data.tipo || !data.prioridad || !data.descripcion) return sendJson(res, 400, { error: "Tipo, prioridad y descripción son obligatorios" });
    const next = db.prepare("SELECT COALESCE(MAX(id), 0) + 1 AS value FROM incidencias").get().value;
    const codigo = `INC-${String(next).padStart(3, "0")}`;
    const result = db.prepare("INSERT INTO incidencias (codigo, tipo, prioridad, descripcion, vuelo_id) VALUES (?, ?, ?, ?, ?)")
      .run(codigo, data.tipo, data.prioridad, data.descripcion, data.vuelo_id || null);
    db.prepare("INSERT INTO bitacora (accion, detalle) VALUES (?, ?)").run("CREAR_INCIDENCIA", `${codigo}: ${data.descripcion}`);
    return sendJson(res, 201, db.prepare("SELECT * FROM incidencias WHERE id = ?").get(result.lastInsertRowid));
  }

  if (req.method === "GET" && url.pathname === "/api/recursos") {
    return sendJson(res, 200, db.prepare("SELECT * FROM recursos ORDER BY tipo, codigo").all());
  }

  // Indicadores del tablero calculados con consultas de conteo.
  if (req.method === "GET" && url.pathname === "/api/metricas") {
    const vuelos = db.prepare("SELECT COUNT(*) AS total FROM vuelos").get().total;
    const llegadas = db.prepare("SELECT COUNT(*) AS total FROM vuelos WHERE tipo = 'Llegada'").get().total;
    const salidas = db.prepare("SELECT COUNT(*) AS total FROM vuelos WHERE tipo = 'Salida'").get().total;
    const retrasados = db.prepare("SELECT COUNT(*) AS total FROM vuelos WHERE estado = 'Retrasado'").get().total;
    const incidencias = db.prepare("SELECT COUNT(*) AS total FROM incidencias WHERE estado != 'Cerrada'").get().total;
    const auditadas = db.prepare("SELECT COUNT(*) AS total FROM bitacora").get().total;
    return sendJson(res, 200, { vuelos, llegadas, salidas, retrasados, incidencias, auditadas, disponibilidad: 99.3 });
  }

  if (req.method === "GET" && url.pathname === "/api/bitacora") {
    return sendJson(res, 200, db.prepare("SELECT * FROM bitacora ORDER BY id DESC LIMIT 50").all());
  }

  return sendJson(res, 404, { error: "Endpoint no encontrado" });
}

/**
 * Sirve los archivos de la carpeta public. Normaliza la ruta y verifica que el archivo
 * quede dentro de public para impedir el acceso a otros archivos (path traversal).
 */
async function staticFile(req, res, url) {
  const requested = url.pathname === "/" ? "/index.html" : url.pathname;
  const safePath = normalize(requested).replace(/^(\.\.[/\\])+/, "");
  const filePath = join(publicDir, safePath);
  if (!filePath.startsWith(publicDir) || !existsSync(filePath)) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Archivo no encontrado");
  }
  const body = await readFile(filePath);
  res.writeHead(200, { "Content-Type": mime[extname(filePath)] || "application/octet-stream" });
  res.end(body);
}

// Despachador: /api/ va a la API y el resto se sirve como archivo estático.
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/api/")) return await api(req, res, url);
    return await staticFile(req, res, url);
  } catch (error) {
    console.error(error);
    sendJson(res, 500, { error: "Error interno del servidor" });
  }
});

// Escucha solo en 127.0.0.1 (este equipo), en el puerto 4173 salvo que se indique otro.
const port = Number(process.env.PORT || 4173);
server.listen(port, "127.0.0.1", () => {
  console.log(`AeroControl Ops disponible en http://127.0.0.1:${port}`);
  console.log(`Base de datos: ${join(dataDir, "aerocontrol.db")}`);
});
