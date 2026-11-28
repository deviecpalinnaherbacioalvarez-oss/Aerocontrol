// Pool MySQL simulado en memoria compartido por las suites de seguridad.
import { hashPassword, legacyHashPassword } from "../../lib/access-control.mjs";

/**
 * Simula el pool de MySQL en memoria para probar el servidor sin una base real.
 * Incluye un usuario por perfil y uno con hash SHA-256 antiguo para probar la migración a scrypt.
 */
export function createInMemoryPool() {
  const db = {
    usuarios: [
      { id: 1, nombre: "Admin", apellido: "AeroControl", dni: "12345678", celular: "987654321", correo: "admin@aerocontrol.local", rol: "Administrador", area: "Sistemas", password_hash: hashPassword("AeroControl1!"), habilitado: 1 },
      { id: 2, nombre: "Carlos", apellido: "Operador", dni: "23456789", celular: "987654322", correo: "operador@aerocontrol.local", rol: "Operador", area: "Operaciones aeroportuarias", password_hash: hashPassword("AeroControl1!"), habilitado: 1 },
      { id: 3, nombre: "Mariana", apellido: "Supervisora", dni: "34567890", celular: "987654323", correo: "supervisor@aerocontrol.local", rol: "Supervisor", area: "Supervision de operaciones", password_hash: hashPassword("AeroControl1!"), habilitado: 1 },
      { id: 4, nombre: "Javier", apellido: "Torre", dni: "45678901", celular: "987654324", correo: "torre@aerocontrol.local", rol: "Supervisor", area: "Torre de control", password_hash: hashPassword("AeroControl1!"), habilitado: 1 },
      { id: 5, nombre: "Rosa", apellido: "CORPAC", dni: "56789012", celular: "987654325", correo: "gerencia@aerocontrol.local", rol: "Administrador", area: "Gerencia CORPAC", password_hash: hashPassword("AeroControl1!"), habilitado: 1 },
      { id: 6, nombre: "Legacy", apellido: "Migrado", dni: "67890123", celular: "987654326", correo: "legacy@aerocontrol.local", rol: "Operador", area: "Plataforma", password_hash: legacyHashPassword("AeroControl1!"), habilitado: 1 }
    ],
    sesiones: [],
    intentos_login: [],
    vuelos: [
      { id: 1, codigo: "AVA240", ruta: "Bogota (BOG)", hora: "15:45", puerta: "A-04", estado: "Embarcando", tipo: "Salida" }
    ],
    incidencias: [
      { id: 1, codigo: "INC-001", tipo: "Operacion", prioridad: "Alta", descripcion: "Demora", estado: "Abierta", vuelo_id: 1, creado_en: new Date().toISOString() }
    ],
    recursos: [
      { id: 1, tipo: "Pista", codigo: "Pista 01", estado: "Disponible", detalle: "Habilitada" }
    ],
    reportes: [
      { id: 1, tipo: "Operacional", titulo: "Reporte diario", contenido: "Detalle", fuente: "vuelos", fecha_generacion: "2026-11-23", eliminado: 0, creado_por: 1, creado_en: new Date().toISOString(), actualizado_en: new Date().toISOString() }
    ],
    solicitudes_operativas: [],
    acciones_rol: [],
    bitacora: [{ id: 1, accion: "INICIALIZACION", detalle: "Init", fecha_hora: new Date().toISOString() }]
  };
  let nextIds = { usuarios: 7, sesiones: 1, vuelos: 2, incidencias: 2, recursos: 2, reportes: 2, solicitudes_operativas: 1, acciones_rol: 1, bitacora: 2 };

  /**
   * Responde a las consultas SQL que usa el servidor reconociéndolas por su texto.
   * Solo cubre las consultas necesarias para las pruebas de seguridad.
   */
  async function query(sql, params = []) {
    const q = sql.replace(/\s+/g, " ").trim();

    if (q.startsWith("SHOW COLUMNS FROM reportes LIKE")) return [[{ Field: "id" }]];

    if (q.startsWith("SELECT u.id, u.nombre") && q.includes("FROM sesiones s")) {
      const tokenHash = params[0];
      const ses = db.sesiones.find(s => s.token_hash === tokenHash);
      if (!ses) return [[]];
      const usr = db.usuarios.find(u => u.id === ses.usuario_id);
      if (!usr) return [[]];
      return [[{ ...usr, expira_en: ses.expira_en }]];
    }

    if (q.startsWith("INSERT INTO sesiones")) {
      const row = { id: nextIds.sesiones++, token_hash: params[0], usuario_id: params[1], expira_en: params[2] };
      db.sesiones.push(row);
      return [{ insertId: row.id }];
    }

    if (q.startsWith("DELETE FROM sesiones WHERE token_hash = ?")) {
      const before = db.sesiones.length;
      db.sesiones = db.sesiones.filter(s => s.token_hash !== params[0]);
      return [{ affectedRows: before - db.sesiones.length }];
    }

    if (q.startsWith("DELETE FROM sesiones WHERE usuario_id = ?")) {
      const before = db.sesiones.length;
      db.sesiones = db.sesiones.filter(s => s.usuario_id !== Number(params[0]));
      return [{ affectedRows: before - db.sesiones.length }];
    }

    if (q.startsWith("SELECT clave, intentos, primer_intento, bloqueado_hasta FROM intentos_login")) {
      const row = db.intentos_login.find(r => r.clave === params[0]);
      return [row ? [row] : []];
    }

    if (q.startsWith("INSERT INTO intentos_login")) {
      const existing = db.intentos_login.find(r => r.clave === params[0]);
      if (existing) {
        existing.intentos = params[1];
        existing.primer_intento = params[2];
        existing.bloqueado_hasta = params[3];
      } else {
        db.intentos_login.push({ clave: params[0], intentos: params[1], primer_intento: params[2], bloqueado_hasta: params[3] });
      }
      return [{ affectedRows: 1 }];
    }

    if (q.startsWith("DELETE FROM intentos_login WHERE clave = ?")) {
      db.intentos_login = db.intentos_login.filter(r => r.clave !== params[0]);
      return [{ affectedRows: 1 }];
    }

    if (q.startsWith("INSERT INTO bitacora")) {
      const row = { id: nextIds.bitacora++, accion: params[0], detalle: params[1], fecha_hora: new Date().toISOString() };
      db.bitacora.unshift(row);
      return [{ insertId: row.id }];
    }

    if (q.startsWith("SELECT * FROM bitacora")) return [db.bitacora.slice(0, 50)];

    if (q.startsWith("INSERT INTO usuarios")) {
      const [, , dni, , correo] = params;
      if (db.usuarios.some(u => u.dni === dni || u.correo === correo)) {
        const err = new Error("Duplicate");
        err.code = "ER_DUP_ENTRY";
        throw err;
      }
      const user = {
        id: nextIds.usuarios++,
        nombre: params[0],
        apellido: params[1],
        dni: params[2],
        celular: params[3],
        correo: params[4],
        rol: params[5],
        area: params[6],
        password_hash: params[7],
        habilitado: 1
      };
      db.usuarios.push(user);
      return [{ insertId: user.id }];
    }

    if (q.startsWith("SELECT * FROM usuarios WHERE dni = ?")) {
      return [db.usuarios.filter(u => u.dni === params[0])];
    }
    if (q.startsWith("SELECT * FROM usuarios WHERE id = ?")) {
      return [db.usuarios.filter(u => u.id === Number(params[0]))];
    }
    if (q.startsWith("SELECT id, nombre, apellido, dni, celular, correo, rol, area, habilitado FROM usuarios WHERE id = ?")) {
      const u = db.usuarios.find(item => item.id === Number(params[0]));
      return [u ? [{ id: u.id, nombre: u.nombre, apellido: u.apellido, dni: u.dni, celular: u.celular, correo: u.correo, rol: u.rol, area: u.area, habilitado: u.habilitado }] : []];
    }
    if (q.startsWith("SELECT id, nombre, apellido, dni, celular, correo, rol, area, habilitado FROM usuarios ORDER BY id")) {
      return [db.usuarios.map(({ password_hash, ...rest }) => rest)];
    }

    if (q.startsWith("UPDATE usuarios SET nombre = ?, apellido = ?, celular = ?, correo = ?, area = ?, password_hash = ? WHERE id = ?")) {
      const u = db.usuarios.find(item => item.id === Number(params[6]));
      Object.assign(u, { nombre: params[0], apellido: params[1], celular: params[2], correo: params[3], area: params[4], password_hash: params[5] });
      return [{ affectedRows: 1 }];
    }
    if (q.startsWith("UPDATE usuarios SET nombre = ?, apellido = ?, celular = ?, correo = ?, area = ? WHERE id = ?")) {
      const u = db.usuarios.find(item => item.id === Number(params[5]));
      Object.assign(u, { nombre: params[0], apellido: params[1], celular: params[2], correo: params[3], area: params[4] });
      return [{ affectedRows: 1 }];
    }
    if (q.startsWith("UPDATE usuarios SET password_hash = ? WHERE id = ?")) {
      const u = db.usuarios.find(item => item.id === Number(params[1]));
      u.password_hash = params[0];
      return [{ affectedRows: 1 }];
    }
    if (q.startsWith("UPDATE usuarios SET nombre = ?, apellido = ?, celular = ?, correo = ?, rol = ?, area = ?, habilitado = ? WHERE id = ?")) {
      const u = db.usuarios.find(item => item.id === Number(params[7]));
      Object.assign(u, { nombre: params[0], apellido: params[1], celular: params[2], correo: params[3], rol: params[4], area: params[5], habilitado: params[6] });
      return [{ affectedRows: 1 }];
    }

    if (q.startsWith("SELECT * FROM vuelos")) return [db.vuelos];
    if (q.startsWith("INSERT INTO vuelos")) {
      if (db.vuelos.some(v => v.codigo === params[0])) {
        const err = new Error("Dup");
        err.code = "ER_DUP_ENTRY";
        throw err;
      }
      db.vuelos.push({ id: nextIds.vuelos++, codigo: params[0], ruta: params[1], hora: params[2], puerta: params[3], estado: params[4], tipo: params[5] });
      return [{ insertId: nextIds.vuelos - 1 }];
    }
    if (q.startsWith("UPDATE vuelos SET estado = ? WHERE id = ?")) {
      const v = db.vuelos.find(item => item.id === Number(params[1]));
      if (!v) return [{ affectedRows: 0 }];
      v.estado = params[0];
      return [{ affectedRows: 1 }];
    }

    if (q.startsWith("SELECT * FROM incidencias")) return [db.incidencias];
    if (q.startsWith("SELECT COUNT(*) AS total FROM incidencias WHERE")) {
      return [[{ total: db.incidencias.filter(i => i.estado === "Abierta").length }]];
    }
    if (q.startsWith("SELECT COUNT(*) AS total FROM incidencias")) return [[{ total: db.incidencias.length }]];
    if (q.startsWith("INSERT INTO incidencias")) {
      db.incidencias.push({ id: nextIds.incidencias++, codigo: params[0], tipo: params[1], prioridad: params[2], descripcion: params[3], estado: "Abierta" });
      return [{ insertId: nextIds.incidencias - 1 }];
    }

    if (q.startsWith("SELECT * FROM recursos WHERE id = ?")) return [db.recursos.filter(r => r.id === Number(params[0]))];
    if (q.startsWith("SELECT * FROM recursos")) return [db.recursos];
    if (q.startsWith("UPDATE recursos SET estado = ? WHERE id = ?")) {
      const r = db.recursos.find(item => item.id === Number(params[1]));
      if (!r) return [{ affectedRows: 0 }];
      r.estado = params[0];
      return [{ affectedRows: 1 }];
    }

    if (q.includes("FROM reportes")) {
      if (q.startsWith("SELECT")) return [db.reportes.filter(r => r.eliminado === 0)];
    }
    if (q.startsWith("INSERT INTO reportes")) {
      const id = nextIds.reportes++;
      db.reportes.push({ id, tipo: params[0], titulo: params[1], contenido: params[2], fecha_generacion: params[3], creado_por: params[4], eliminado: 0 });
      return [{ insertId: id }];
    }
    if (q.startsWith("UPDATE reportes SET tipo = ?")) {
      const r = db.reportes.find(item => item.id === Number(params[4]) && item.eliminado === 0);
      if (!r) return [{ affectedRows: 0 }];
      Object.assign(r, { tipo: params[0], titulo: params[1], contenido: params[2], fecha_generacion: params[3] });
      return [{ affectedRows: 1 }];
    }
    if (q.startsWith("UPDATE reportes SET eliminado = 1")) {
      const r = db.reportes.find(item => item.id === Number(params[0]) && item.eliminado === 0);
      if (!r) return [{ affectedRows: 0 }];
      r.eliminado = 1;
      return [{ affectedRows: 1 }];
    }

    if (q.startsWith("SELECT") && q.includes("FROM solicitudes_operativas WHERE codigo = ?")) {
      return [db.solicitudes_operativas.filter(s => s.codigo === params[0])];
    }
    if (q.startsWith("SELECT") && q.includes("FROM solicitudes_operativas")) {
      return [db.solicitudes_operativas.filter(s => s.estado === "Pendiente")];
    }
    if (q.startsWith("INSERT INTO solicitudes_operativas")) {
      let existing = db.solicitudes_operativas.find(s => s.codigo === params[0]);
      if (!existing) {
        existing = { id: nextIds.solicitudes_operativas++, codigo: params[0], estado: "Pendiente" };
        db.solicitudes_operativas.push(existing);
      }
      Object.assign(existing, { ruta: params[1], hora: params[2], puerta: params[3], tipo: params[4], motivo: params[5], origen_vuelo: params[6], dueAt: Date.now(), estado: "Pendiente" });
      return [{ insertId: existing.id }];
    }
    if (q.startsWith("UPDATE solicitudes_operativas SET estado = ? WHERE id = ?")) {
      const s = db.solicitudes_operativas.find(item => item.id === Number(params[1]));
      if (!s) return [{ affectedRows: 0 }];
      s.estado = params[0];
      return [{ affectedRows: 1 }];
    }

    if (q.includes("FROM acciones_rol ar")) return [db.acciones_rol];
    if (q.startsWith("INSERT INTO acciones_rol")) {
      const id = nextIds.acciones_rol++;
      db.acciones_rol.push({ id, usuario_id: params[0], actor: params[1], tipo: params[2], detalle: params[3], datos: params[4], creado_en: new Date().toISOString() });
      return [{ insertId: id }];
    }

    if (q.startsWith("SELECT COUNT(*) AS total FROM vuelos WHERE tipo = 'Llegada'")) return [[{ total: db.vuelos.filter(v => v.tipo === "Llegada").length }]];
    if (q.startsWith("SELECT COUNT(*) AS total FROM vuelos WHERE tipo = 'Salida'")) return [[{ total: db.vuelos.filter(v => v.tipo === "Salida").length }]];
    if (q.startsWith("SELECT COUNT(*) AS total FROM vuelos WHERE estado = 'Retrasado'")) return [[{ total: db.vuelos.filter(v => v.estado === "Retrasado").length }]];
    if (q.startsWith("SELECT COUNT(*) AS total FROM bitacora")) return [[{ total: db.bitacora.length }]];

    throw new Error(`Unhandled SQL in mock pool: ${q}`);
  }

  return { db, query };
}
