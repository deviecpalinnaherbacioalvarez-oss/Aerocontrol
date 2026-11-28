// AeroControl Ops - SPA principal (extraído de index.html para cumplir CSP sin 'unsafe-inline').
"use strict";

// Punto 7: CSP bloquea atributos style en línea. Los estilos dinámicos se declaran como data-dyn-style
// y se aplican vía CSSOM (permitido por CSP) cuando los elementos entran al DOM.
(function applyDynamicStyles() {
  const apply = node => {
    if (!(node instanceof Element)) return;
    if (node.hasAttribute("data-dyn-style")) node.style.cssText = node.getAttribute("data-dyn-style");
    node.querySelectorAll("[data-dyn-style]").forEach(el => { el.style.cssText = el.getAttribute("data-dyn-style"); });
  };
  apply(document.documentElement);
  new MutationObserver(records => {
    for (const record of records) {
      if (record.type === "attributes") apply(record.target);
      record.addedNodes.forEach(apply);
    }
  }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-dyn-style"] });
})();

// Punto 7: protección CSRF (double-submit). Toda petición que modifica datos envía el token de la cookie.
const CSRF_COOKIE_NAME = "aerocontrol_csrf";
/** Lee el token CSRF que el servidor dejó en la cookie aerocontrol_csrf. */
function readCsrfToken() {
  const match = document.cookie.split(";").map(part => part.trim()).find(part => part.startsWith(CSRF_COOKIE_NAME + "="));
  return match ? decodeURIComponent(match.slice(CSRF_COOKIE_NAME.length + 1)) : "";
}
// Envuelve window.fetch: toda petición propia que modifica datos (POST, PATCH, DELETE) agrega
// la cabecera X-CSRF-Token. Así el servidor rechaza peticiones falsificadas desde otro sitio.
(function protectFetch() {
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init = {}) => {
    const method = String(init.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.origin === location.origin && !["GET", "HEAD", "OPTIONS"].includes(method)) {
      const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
      headers.set("X-CSRF-Token", readCsrfToken());
      init = { ...init, headers, credentials: "same-origin" };
    }
    return nativeFetch(input, init);
  };
  document.querySelectorAll("input[name='csrf_token']").forEach(input => { input.value = readCsrfToken(); });
})();

// Punto 8: la contraseña nunca sale del navegador en texto plano. Se exige contexto seguro (HTTPS) y se cifra
// con RSA-OAEP SHA-256 usando la clave pública del servidor y un nonce de un solo uso (anti-replay).
/** Exige un contexto seguro (HTTPS) y la API Web Crypto antes de cifrar credenciales. */
function ensureSecureTransport() {
  if (!window.isSecureContext || !window.crypto?.subtle) {
    throw new Error("Conexión no segura: abre AeroControl Ops con HTTPS para enviar credenciales.");
  }
}
/** Convierte texto Base64 a bytes (para importar la clave pública del servidor). */
function base64ToBytes(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}
/** Convierte bytes a Base64 para enviar el texto cifrado dentro del JSON. */
function bytesToBase64(buffer) {
  let binary = "";
  new Uint8Array(buffer).forEach(byte => { binary += String.fromCharCode(byte); });
  return btoa(binary);
}
/**
 * Punto 8: cifra una contraseña en el navegador antes de enviarla.
 * 1. Pide al servidor su clave pública y un nonce de un solo uso (/api/auth/crypto-challenge).
 * 2. Cifra {contraseña, nonce, hora} con RSA-OAEP SHA-256.
 * Un nonce que ya se usó o venció hace que el servidor rechace el sobre (anti-replay).
 */
async function encryptSecret(secret) {
  ensureSecureTransport();
  const response = await fetch("/api/auth/crypto-challenge", { cache: "no-store" });
  if (!response.ok) throw new Error("No se pudo preparar el cifrado de credenciales.");
  const challenge = await response.json();
  const key = await crypto.subtle.importKey("spki", base64ToBytes(challenge.publicKey), { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]);
  const payload = new TextEncoder().encode(JSON.stringify({ p: secret, n: challenge.nonce, t: Date.now() }));
  const cipher = await crypto.subtle.encrypt({ name: "RSA-OAEP" }, key, payload);
  return { keyId: challenge.keyId, nonce: challenge.nonce, data: bytesToBase64(cipher) };
}

// Título y subtítulo de cada vista del menú principal.
const views = {
  dashboard: ["Resumen de operaciones", "Monitoreo activo de vuelos, recursos, tráfico e incidencias."],
  vuelos: ["Vuelos en tiempo real", "Consulta, registro y actualización de operaciones de vuelo."],
  programacion: ["Programación operativa", "Planificación por turnos y seguimiento de actividades."],
  trafico: ["Control de tráfico", "Radar operacional y monitoreo de aeronaves detectadas."],
  recursos: ["Recursos operativos", "Estado de pistas, puertas, posiciones y soporte aeroportuario."],
  reportes: ["Reportes y estadísticas", "Indicadores consolidados para supervisión y toma de decisiones."],
  perfil: ["Perfil de usuario", "Gestión de datos del operador autenticado."]
};

// Matriz de permisos por perfil (Punto 6): qué vistas ve y qué acciones puede ejecutar cada uno.
// En el navegador solo oculta botones; el servidor vuelve a validar cada permiso en la API.
const actorPermissions = {
  administrador: {
    label: "Administrador del sistema",
    views: ["dashboard", "vuelos", "programacion", "trafico", "recursos", "reportes", "perfil"],
    actions: ["createFlight", "changeFlight", "simulateIncident", "updateResource", "generateReport"]
  },
  operador: {
    label: "Operador aeroportuario",
    views: ["dashboard", "vuelos", "programacion", "recursos", "perfil"],
    actions: ["createFlight", "changeFlight", "simulateIncident", "updateResource"]
  },
  supervisor: {
    label: "Supervisor de operaciones",
    views: ["dashboard", "programacion", "trafico", "recursos", "reportes", "perfil"],
    actions: ["updateResource", "generateReport"]
  },
  torre: {
    label: "Torre de control",
    views: ["dashboard", "vuelos", "programacion", "trafico", "perfil"],
    actions: ["changeFlight"]
  },
  gerencia: {
    label: "Gerencia / CORPAC",
    views: ["dashboard", "reportes", "perfil"],
    actions: ["generateReport"]
  }
};

// Estado global de la aplicación: usuario en sesión y datos cargados desde la API.
let currentUser = null;
let flights = [];
let alerts = [];
let resources = [];
let metrics = {};
let users = [];
let reportEdits = {};
let generatedReports = [];
let roleActions = [];
let deletedReports = [];
let incomingFlights = [];
let departureQueue = [];
let liveOpsTimer = null;
let departureQueueTimer = null;
let liveOpsBusy = false;

// Color del badge de cada estado de vuelo (semáforo: ok = verde, warn = ámbar, bad = rojo).
const statusClass = {
  "En hora": "ok",
  "Embarcando": "warn",
  "Retrasado": "bad",
  "Programado": "neutral",
  "Finalizado": "info",
  "En vuelo": "info"
};

const toast = document.getElementById("toast");

/**
 * Muestra una notificación breve. Los errores se anuncian como alerta (aria-live assertive)
 * y el resto como estado (polite), para que los lectores de pantalla los lean (WCAG 4.1.3).
 */
function showToast(message, isError = false) {
  const hasError = isError || /error|no se pudo|incorrect|falló|invalido/i.test(message);
  toast.setAttribute("role", hasError ? "alert" : "status");
  toast.setAttribute("aria-live", hasError ? "assertive" : "polite");
  toast.textContent = "";
  requestAnimationFrame(() => {
    toast.textContent = message;
    toast.classList.add("show");
  });
  setTimeout(() => toast.classList.remove("show"), 2600);
}

/**
 * Escapa los caracteres especiales de HTML. Todo dato que viene de la API pasa por aquí
 * antes de insertarse con innerHTML, lo que evita ataques XSS.
 */
function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

// Política de contraseñas mostrada al usuario. Debe coincidir con la que valida el servidor
// en lib/access-control.mjs.
const PASSWORD_REQUIREMENTS = [
  { label: "10 a 72 caracteres", test: value => value.length >= 10 && value.length <= 72 },
  { label: "Una letra mayúscula", test: value => /[A-Z]/.test(value) },
  { label: "Una letra minúscula", test: value => /[a-z]/.test(value) },
  { label: "Un número", test: value => /\d/.test(value) },
  { label: "Un símbolo", test: value => /[^A-Za-z0-9\s]/.test(value) },
  { label: "Sin espacios", test: value => !/\s/.test(value) }
];

/** Devuelve la lista de requisitos de la política que la contraseña todavía no cumple. */
function passwordPolicyIssues(value) {
  const password = String(value || "");
  return PASSWORD_REQUIREMENTS.filter(rule => !rule.test(password)).map(rule => rule.label);
}

/** Pinta la lista de requisitos y marca en verde los que ya se cumplen mientras el usuario escribe. */
function renderPasswordPolicy(inputId, listId) {
  const input = document.getElementById(inputId);
  const list = document.getElementById(listId);
  if (!input || !list) return;
  const password = input.value;
  list.innerHTML = PASSWORD_REQUIREMENTS.map(rule =>
    `<li class="${rule.test(password) ? "valid" : ""}">${rule.label}</li>`
  ).join("");
}

/** Conecta el botón Mostrar/Ocultar contraseña y actualiza su aria-label para lectores de pantalla. */
function setupPasswordVisibility(buttonId, inputIds) {
  const button = document.getElementById(buttonId);
  const inputs = inputIds.map(id => document.getElementById(id)).filter(Boolean);
  if (!button || !inputs.length) return;
  button.addEventListener("click", () => {
    const show = inputs[0].type === "password";
    inputs.forEach(input => { input.type = show ? "text" : "password"; });
    button.textContent = show ? "Ocultar" : "Mostrar";
    button.setAttribute("aria-label", show ? "Ocultar contraseña" : "Mostrar contraseña");
  });
}

let loginLockTimer = null;

/**
 * Límite de intentos: tras la respuesta 429 del servidor, deshabilita el botón de ingreso
 * y muestra una cuenta regresiva hasta que termina el bloqueo.
 */
function setLoginLock(seconds) {
  clearInterval(loginLockTimer);
  const button = document.getElementById("loginSubmitButton");
  const message = document.getElementById("loginSecurityMessage");
  let remaining = Math.max(0, Number(seconds) || 0);

  const update = () => {
    if (remaining <= 0) {
      clearInterval(loginLockTimer);
      button.disabled = false;
      button.textContent = "Entrar al sistema";
      message.classList.remove("error");
      message.textContent = "Máximo 5 intentos. Al alcanzar el límite, el acceso se bloquea durante 15 minutos.";
      return;
    }
    const minutes = Math.floor(remaining / 60);
    const secs = remaining % 60;
    button.disabled = true;
    button.textContent = `Bloqueado ${minutes}:${String(secs).padStart(2, "0")}`;
    message.classList.add("error");
    message.textContent = `Acceso bloqueado temporalmente. Intenta nuevamente en ${minutes}:${String(secs).padStart(2, "0")}.`;
    remaining -= 1;
  };

  update();
  loginLockTimer = setInterval(update, 1000);
}

setupPasswordVisibility("toggleLoginPassword", ["loginPassword"]);
setupPasswordVisibility("toggleRegisterPassword", ["registerPassword", "registerPasswordConfirm"]);
setupPasswordVisibility("toggleProfilePassword", ["profilePassword", "profilePasswordConfirm"]);
document.getElementById("registerPassword").addEventListener("input", () => renderPasswordPolicy("registerPassword", "registerPasswordPolicy"));
document.getElementById("profilePassword").addEventListener("input", () => renderPasswordPolicy("profilePassword", "profilePasswordPolicy"));
renderPasswordPolicy("registerPassword", "registerPasswordPolicy");
renderPasswordPolicy("profilePassword", "profilePasswordPolicy");

/** Iniciales del usuario para el avatar (por ejemplo, "AC"). */
function initials(user) {
  return `${user?.nombre?.[0] || ""}${user?.apellido?.[0] || ""}`.toUpperCase() || "US";
}

// Áreas que se ofrecen en el formulario de registro según el rol elegido.
const AREAS_BY_ROLE = {
  "Operador": ["Operaciones aeroportuarias", "Plataforma", "Rampa"],
  "Supervisor": ["Operaciones aeroportuarias", "Torre de control", "Seguridad aeroportuaria"],
  "Administrador": ["Torre de control", "Gerencia", "Sistemas"]
};

/** Rellena el selector de áreas del registro según el rol seleccionado. */
function populateRegisterAreas() {
  const roleSelect = document.getElementById("registerRole");
  const areaSelect = document.getElementById("registerArea");
  const options = AREAS_BY_ROLE[roleSelect.value] || AREAS_BY_ROLE["Operador"];
  const previous = areaSelect.value;
  areaSelect.innerHTML = options.map(area => `<option value="${area}">${area}</option>`).join("");
  areaSelect.value = options.includes(previous) ? previous : options[0];
}

document.getElementById("registerRole").addEventListener("change", populateRegisterAreas);
populateRegisterAreas();

/** Muestra la pantalla de acceso con la pestaña de inicio de sesión o la de registro. */
function showAuth(mode = "login") {
  document.getElementById("authScreen").classList.remove("hidden");
  document.getElementById("appShell").classList.add("hidden");
  const isLogin = mode === "login";
  document.getElementById("loginForm").classList.toggle("hidden", !isLogin);
  document.getElementById("registerForm").classList.toggle("hidden", isLogin);

  const showLogin = document.getElementById("showLogin");
  const showRegister = document.getElementById("showRegister");
  showLogin.classList.toggle("active", isLogin);
  showRegister.classList.toggle("active", !isLogin);
  showLogin.setAttribute("aria-selected", isLogin ? "true" : "false");
  showRegister.setAttribute("aria-selected", !isLogin ? "true" : "false");

  // Roving tabindex para accesibilidad WAI-ARIA tabs (WCAG 2.4.3):
  showLogin.setAttribute("tabindex", isLogin ? "0" : "-1");
  showRegister.setAttribute("tabindex", isLogin ? "-1" : "0");
}

/** Oculta la pantalla de acceso y muestra la aplicación principal. */
function showApp() {
  document.getElementById("authScreen").classList.add("hidden");
  document.getElementById("appShell").classList.remove("hidden");
}

/**
 * Traduce rol + área del usuario a uno de los cinco perfiles de permisos:
 * administrador, gerencia, supervisor, torre u operador.
 */
function actorKey(user = currentUser) {
      const area = String(user?.area || "").toLowerCase();
      const role = String(user?.rol || "").toLowerCase();
      if (role.includes("administrador")) {
        if (area.includes("gerencia") || area.includes("corpac")) return "gerencia";
        return "administrador";
      }
      if (role.includes("supervisor")) {
        if (area.includes("torre")) return "torre";
        return "supervisor";
      }
      return "operador";
    }

/** Permisos del usuario en sesión (si no se reconoce el perfil, los de operador). */
function currentPermissions() {
      return actorPermissions[actorKey()] || actorPermissions.operador;
    }

/** Indica si el perfil actual puede ejecutar una acción (por ejemplo, "createFlight"). */
function canUse(action) {
      return currentPermissions().actions.includes(action);
    }

/** Indica si el perfil actual puede abrir una vista del menú. */
function canView(id) {
      return currentPermissions().views.includes(id);
    }

/** Oculta las opciones del menú y los botones que el perfil actual no puede usar. */
function applyPermissions() {
      const permissions = currentPermissions();
      document.querySelectorAll("nav button[data-view]").forEach(btn => {
        btn.classList.toggle("hidden", !permissions.views.includes(btn.dataset.view));
      });
      document.getElementById("openFlightModal").classList.toggle("hidden", !canUse("createFlight"));
      document.getElementById("simulateIncident").classList.toggle("hidden", !canUse("simulateIncident"));
      document.getElementById("generateReport").classList.toggle("hidden", !canUse("generateReport"));
      document.getElementById("userRole").textContent = `${permissions.label} · ${currentUser.area}`;
      document.getElementById("profileMeta").textContent = `${permissions.label} · ${currentUser.area}`;
    }

/** Copia los datos del usuario en sesión a la barra lateral y al formulario de perfil. */
function updateUserUI() {
  if (!currentUser) return;
  const fullName = `${currentUser.nombre} ${currentUser.apellido}`;
  document.getElementById("userAvatar").textContent = initials(currentUser);
  document.getElementById("userName").textContent = fullName;
  document.getElementById("userRole").textContent = `${currentUser.rol} · ${currentUser.area}`;
  document.getElementById("profileAvatar").textContent = initials(currentUser);
  document.getElementById("profileFullName").textContent = fullName;
  document.getElementById("profileMeta").textContent = `${currentUser.rol} · ${currentUser.area}`;
  document.getElementById("profileName").value = currentUser.nombre;
  document.getElementById("profileLastName").value = currentUser.apellido;
  document.getElementById("profileDni").value = currentUser.dni;
  document.getElementById("profileRole").value = currentUser.rol;
  document.getElementById("profilePhone").value = currentUser.celular;
  document.getElementById("profileEmail").value = currentUser.correo;
  document.getElementById("profileArea").value = currentUser.area;
  document.getElementById("profilePassword").value = "";
  document.getElementById("profilePasswordConfirm").value = "";
  renderPasswordPolicy("profilePassword", "profilePasswordPolicy");
}

/**
 * Arranca la sesión en la interfaz: guarda el usuario, aplica permisos, carga los datos
 * de la API, pinta todas las vistas e inicia la simulación de operaciones en vivo.
 */
async function startSession(user) {
  currentUser = user;
  updateUserUI();
  showApp();
  applyPermissions();
  await Promise.all([loadData(), loadUsers()]);
  renderAll();
  startLiveOpsLoop();
  setView("dashboard");
}

/** Cambia la vista visible. Si el perfil no tiene acceso a ella, vuelve al panel de control. */
function setView(id) {
      if (!canView(id)) {
        showToast("Tu perfil no tiene acceso a esta función.");
        id = "dashboard";
      }
      document.querySelectorAll(".view").forEach(view => view.classList.add("hidden"));
      document.getElementById(id).classList.remove("hidden");
      document.querySelectorAll("nav button").forEach(btn => btn.classList.toggle("active", btn.dataset.view === id));
      document.getElementById("viewTitle").textContent = views[id][0];
      document.getElementById("viewSubtitle").textContent = views[id][1];
      syncTowerSimulator();
      if (id === "trafico") refreshTowerSource();
    }
/**
 * Hash numérico simple de un texto. Sirve para que los datos simulados de un vuelo
 * (aeronave, demora, etc.) salgan siempre iguales para el mismo vuelo.
 */
function hashText(value) {
  return String(value || "").split("").reduce((total, char) => ((total * 31) + char.charCodeAt(0)) >>> 0, 7);
}

/** Elige un elemento de la lista de forma determinista a partir de la semilla. */
function pickSeeded(list, seed) {
  return list[Math.abs(seed) % list.length];
}

/** Suma minutos a una hora "HH:MM" y devuelve la nueva hora en el mismo formato. */
function formatTimeOffset(timeText, minutes) {
  const [hours = 0, mins = 0] = String(timeText || "00:00").split(":").map(Number);
  const date = new Date();
  date.setHours(hours, mins + minutes, 0, 0);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Convierte una hora "HH:MM" a minutos desde la medianoche. */
function minutesFromTime(timeText) {
  const [hours = 0, mins = 0] = String(timeText || "00:00").split(":").map(Number);
  return (hours * 60) + mins;
}

/** Minutos transcurridos del día actual. */
function currentMinutesOfDay() {
  const now = new Date();
  return (now.getHours() * 60) + now.getMinutes();
}

/** Indica si el vuelo es una salida (por su tipo o porque la ruta parte de Lima). */
function isDepartureFlight(flight) {
  const type = String(flight.tipo || "").toLowerCase();
  const route = String(flight.ruta || "").toLowerCase();
  return type.includes("salida") || route.startsWith("lima") || route.includes("lim) -");
}

/**
 * Duración estimada del vuelo en minutos: de 55 a 124 para rutas nacionales y de 190 a 659
 * para internacionales. Se calcula con el hash del vuelo para que sea estable.
 */
function estimatedFlightDuration(flight) {
  const seed = hashText(`${flight.codigo}-${flight.ruta}`);
  const route = String(flight.ruta || "");
  const domesticCodes = ["CUZ", "AQP", "TPP", "CIX", "PIU", "IQT", "TRU", "LIM"];
  const routeCodes = [...route.matchAll(/\(([A-Z]{3})\)/g)].map(match => match[1]);
  const isDomestic = routeCodes.length >= 2 && routeCodes.every(code => domesticCodes.includes(code));
  return isDomestic ? 55 + (seed % 70) : 190 + (seed % 470);
}

/** Hora de salida programada y hora de llegada estimada del vuelo. */
function flightTimes(flight) {
  const departure = flight.hora || currentFlightTime?.() || "00:00";
  const arrival = formatTimeOffset(departure, estimatedFlightDuration(flight));
  return { departure, arrival };
}

/** Motivo de demora simulado (siempre el mismo para el mismo vuelo y estado). */
function flightDelayReason(flight) {
  const reasons = [
    "demora por separación de tráfico en aproximación",
    "espera de autorización por congestión de pista",
    "restricción meteorológica en ruta",
    "verificación técnica previa al despacho",
    "reprogramación por ocupación temporal de puerta",
    "ajuste de secuencia solicitado por torre de control"
  ];
  return pickSeeded(reasons, hashText(`${flight.codigo}-${flight.estado}-${flight.ruta}`));
}

/**
 * Estado operacional que se muestra en pantalla. Para las salidas se recalcula con la hora
 * actual: "En vuelo" entre la salida y la llegada estimada y "Finalizado" después.
 * Considera los vuelos nocturnos que cruzan la medianoche.
 */
function operationalStatusFor(flight) {
  if (flight.estado === "Finalizado") return "Finalizado";
  if (!isDepartureFlight(flight)) return flight.estado;
  const { departure } = flightTimes(flight);
  const start = minutesFromTime(departure);
  const end = start + estimatedFlightDuration(flight);
  const now = currentMinutesOfDay();
  const adjustedNow = now < start && start > 1080 ? now + 1440 : now;
  const delayedByPattern = hashText(`${flight.codigo}-${flight.ruta}`) % 7 === 0;
  if (adjustedNow >= end) return "Finalizado";
  if (flight.estado === "Retrasado" || delayedByPattern) return "Retrasado";
  if (adjustedNow >= start && adjustedNow < end) return "En vuelo";
  return flight.estado || "Programado";
}

/**
 * Genera la fila HTML de un vuelo. Los botones de acción solo aparecen si el perfil
 * puede cambiar vuelos; los demás perfiles solo ven la comunicación.
 */
function flightRow(flight, full = false) {
  const status = operationalStatusFor(flight);
  const cls = statusClass[status] || "neutral";
  const times = flightTimes(flight);
  const canDepart = canUse("changeFlight") && status !== "Finalizado";
  const officialLabel = String(flight.tipo || "").toLowerCase() === "llegada" ? "Confirmar llegada" : "Salida oficial";
  const actionButtons = canDepart
    ? `<button class="btn small secondary" data-open-comms="${flight.id}">Comunicar</button> <button class="btn small secondary" data-official-departure="${flight.id}">${officialLabel}</button>${full ? ` <button class="btn small secondary" data-toggle-status="${flight.id}">Cambiar estado</button>` : ""}`
    : `<button class="btn small secondary" data-open-comms="${flight.id}">Ver comunicación</button>`;
  return `<tr data-flight-detail="${flight.id}">
    <td><strong>${escapeHtml(flight.codigo)}</strong><br><span data-dyn-style="color:var(--muted);font-size:12px">${escapeHtml(flight.tipo)}</span></td>
    <td>${escapeHtml(flight.ruta)}</td>
    <td>${escapeHtml(times.departure)}</td>
    <td>${escapeHtml(times.arrival)}</td>
    <td>${escapeHtml(flight.puerta)}</td>
    <td><span class="badge ${cls}">${escapeHtml(status.toUpperCase())}</span></td>
    <td>${actionButtons}</td>
  </tr>`;
}

/** Separa una ruta "Ciudad (COD) - Ciudad (COD)" en origen y destino, con ciudad y código IATA. */
function parseFlightRoute(route) {
  const [rawFrom = "Lima (LIM)", rawTo = "Operación aeroportuaria"] = String(route || "").split(" - ");
  const codeFrom = rawFrom.match(/\(([A-Z]{3})\)/)?.[1] || rawFrom.slice(0, 3).toUpperCase();
  const codeTo = rawTo.match(/\(([A-Z]{3})\)/)?.[1] || rawTo.slice(0, 3).toUpperCase();
  return {
    from: rawFrom.trim(),
    to: rawTo.trim(),
    fromCode: codeFrom,
    toCode: codeTo,
    fromCity: rawFrom.replace(/\s*\([A-Z]{3}\)/, "").trim(),
    toCity: rawTo.replace(/\s*\([A-Z]{3}\)/, "").trim()
  };
}

/**
 * Arma la ficha simulada del vuelo (aerolínea, aeronave, altitud, velocidad, posición, etc.).
 * Todos los valores derivan del hash del vuelo, así la ficha no cambia entre aperturas.
 */
function buildFlightDetails(flight) {
  const status = operationalStatusFor(flight);
  const seed = hashText(`${flight.codigo}-${flight.ruta}-${flight.hora}`);
  const route = parseFlightRoute(flight.ruta);
  const times = flightTimes(flight);
  const airlines = {
    LAT: "LATAM Airlines", AVA: "Avianca", SKY: "Sky Airline", AAL: "American Airlines",
    IBE: "Iberia", CPA: "Copa Airlines", AER: "AeroControl Ops", JAT: "JetSMART"
  };
  const prefix = String(flight.codigo || "AER").replace(/[^A-Z]/g, "").slice(0, 3);
  const aircrafts = ["Airbus A320neo", "Airbus A321", "Boeing 737 MAX 8", "Boeing 737 MAX 9", "Boeing 787-9", "Airbus A350-900"];
  const planeImages = [
    "https://images.unsplash.com/photo-1436491865332-7a61a109cc05?auto=format&fit=crop&w=900&q=80",
    "https://images.unsplash.com/photo-1542296332-2e4473faf563?auto=format&fit=crop&w=900&q=80",
    "https://images.unsplash.com/photo-1569154941061-e231b4725ef1?auto=format&fit=crop&w=900&q=80",
    "https://images.unsplash.com/photo-1529074963764-98f45c47344b?auto=format&fit=crop&w=900&q=80",
    "https://images.unsplash.com/photo-1483450388369-9ed95738483c?auto=format&fit=crop&w=900&q=80"
  ];
  const distance = 420 + (seed % 6200);
  const progress = status === "Finalizado" ? 100 : status === "En vuelo" ? 30 + (seed % 55) : 8 + (seed % 22);
  const altitude = status === "Finalizado" ? "0 ft" : status === "En vuelo" ? `${(280 + (seed % 120)) * 100} ft` : "En plataforma";
  const speed = status === "Finalizado" ? "0 kt" : status === "En vuelo" ? `${360 + (seed % 155)} kt` : "0 kt";
  const lat = (-12.02 + ((seed % 260) - 130) / 100).toFixed(5);
  const lon = (-77.04 + (((seed >> 4) % 300) - 150) / 100).toFixed(5);
  return {
    airline: airlines[prefix] || "AeroControl Ops",
    aircraft: pickSeeded(aircrafts, seed),
    image: pickSeeded(planeImages, seed),
    registration: `${prefix || "AER"}-${String(1000 + (seed % 8999))}`,
    msn: String(42000 + (seed % 9000)),
    age: `${1 + (seed % 12)} años`,
    distance,
    progress,
    scheduled: times.departure,
    actual: status === "En vuelo" ? "En vuelo" : status === "Finalizado" ? "Arribado" : status,
    estimated: times.arrival,
    delayReason: flightDelayReason(flight),
    status,
    altitude,
    speed,
    vertical: status === "En vuelo" ? `${300 + (seed % 1800)} ft/min` : "0 ft/min",
    track: `${seed % 360}°`,
    trueSpeed: speed,
    mach: status === "En vuelo" ? `0.${72 + (seed % 12)}` : "0.00",
    wind: `${6 + (seed % 18)} kt`,
    temperature: `${12 + (seed % 18)} °C`,
    squawk: String(1000 + (seed % 7000)),
    lat,
    lon,
    route
  };
}

/** Cierra el modal con la ficha del vuelo. */
function closeFlightDetail() {
  document.getElementById("flightDetailModal")?.classList.remove("show");
}

/** Abre el modal con la ficha detallada del vuelo seleccionado. */
function showFlightDetail(id) {
  const flight = flights.find(item => item.id === Number(id));
  if (!flight) return showToast("No se encontró el vuelo seleccionado.");
  const detail = buildFlightDetails(flight);
  const cls = statusClass[detail.status] || "neutral";
  const card = document.getElementById("flightDetailCard");
  card.innerHTML = `
    <div class="flight-detail-hero" data-dyn-style="background-image: linear-gradient(135deg, rgba(0, 36, 64, .86), rgba(6, 95, 70, .72)), url('${detail.image}');">
      <div class="flight-detail-top">
        <div>
          <div class="flight-code-large">${escapeHtml(flight.codigo)}</div>
          <div class="flight-airline">${escapeHtml(detail.airline)} · ${escapeHtml(flight.tipo)} · <span class="badge ${cls}">${escapeHtml(detail.status)}</span></div>
        </div>
        <button class="detail-close" type="button" data-close-flight-detail aria-label="Cerrar">×</button>
      </div>
      <div class="flight-route-display">
        <div><div class="airport-code">${escapeHtml(detail.route.fromCode)}</div><div class="airport-city">${escapeHtml(detail.route.fromCity)}</div></div>
        <div class="route-plane">&#9992;</div>
        <div><div class="airport-code">${escapeHtml(detail.route.toCode)}</div><div class="airport-city">${escapeHtml(detail.route.toCity)}</div></div>
      </div>
    </div>
    <div class="flight-times">
      <div class="flight-time-box"><span>Programado</span><strong>${escapeHtml(detail.scheduled)}</strong></div>
      <div class="flight-time-box"><span>Actual</span><strong>${escapeHtml(detail.actual)}</strong></div>
      <div class="flight-time-box"><span>Estimado</span><strong>${escapeHtml(detail.estimated)}</strong></div>
    </div>
    <div class="flight-progress">
      <div class="flight-progress-meta"><span>${escapeHtml(detail.distance.toLocaleString("es-PE"))} km estimados</span><span>${detail.progress}%</span></div>
      <div class="flight-progress-track"><span data-dyn-style="width:${detail.progress}%"></span></div>
      <div class="flight-progress-meta"><span>${escapeHtml(flight.puerta)} · puerta/posición</span><span>${escapeHtml(detail.status)}</span></div>
    </div>
    <section class="detail-section">
      <div class="detail-section-title">Aeronave y operación <span>Más información</span></div>
      <div class="detail-grid">
        <div class="detail-cell"><span>Aircraft type</span><strong>${escapeHtml(detail.aircraft)}</strong></div>
        <div class="detail-cell"><span>Registro</span><strong>${escapeHtml(detail.registration)}</strong></div>
        <div class="detail-cell"><span>Serial number (MSN)</span><strong>${escapeHtml(detail.msn)}</strong></div>
        <div class="detail-cell"><span>Edad</span><strong>${escapeHtml(detail.age)}</strong></div>
        <div class="detail-cell"><span>Categoría</span><strong>Passenger</strong></div>
        <div class="detail-cell"><span>Estado</span><strong>${escapeHtml(detail.status)}</strong></div>
        <div class="detail-cell"><span>Comunicación</span><strong>${escapeHtml(detail.delayReason)}</strong></div>
      </div>
    </section>
    <section class="detail-section">
      <div class="detail-section-title green">Velocidad y altitud</div>
      <div class="detail-grid">
        <div class="detail-cell"><span>Altitud barométrica</span><strong>${escapeHtml(detail.altitude)}</strong></div>
        <div class="detail-cell"><span>Velocidad vertical</span><strong>${escapeHtml(detail.vertical)}</strong></div>
        <div class="detail-cell"><span>Ground speed</span><strong>${escapeHtml(detail.speed)}</strong></div>
        <div class="detail-cell"><span>Track</span><strong>${escapeHtml(detail.track)}</strong></div>
        <div class="detail-cell"><span>True airspeed</span><strong>${escapeHtml(detail.trueSpeed)}</strong></div>
        <div class="detail-cell"><span>Mach</span><strong>${escapeHtml(detail.mach)}</strong></div>
      </div>
    </section>
    <section class="detail-section">
      <div class="detail-section-title slate">Data source - Terrestrial ADS-B</div>
      <div class="detail-grid">
        <div class="detail-cell"><span>Squawk</span><strong>${escapeHtml(detail.squawk)}</strong></div>
        <div class="detail-cell"><span>Fuente</span><strong>Radar operacional</strong></div>
        <div class="detail-cell"><span>Latitud</span><strong>${escapeHtml(detail.lat)}</strong></div>
        <div class="detail-cell"><span>Longitud</span><strong>${escapeHtml(detail.lon)}</strong></div>
        <div class="detail-cell"><span>Viento</span><strong>${escapeHtml(detail.wind)}</strong></div>
        <div class="detail-cell"><span>Temperatura</span><strong>${escapeHtml(detail.temperature)}</strong></div>
      </div>
      <div class="detail-note">Ficha generada desde la programación activa del sistema AeroControl Ops. La información permite a torre, supervisión y administración revisar características del vuelo antes de cambiar su estado.</div>
    </section>
  `;
  document.getElementById("flightDetailModal")?.classList.add("show");
}
/**
 * Pinta las tablas de vuelos activos (4 en el panel y todos en la vista Vuelos) aplicando
 * el filtro de búsqueda, y actualiza los indicadores de llegadas, salidas y demora.
 */
function renderFlights(filter = "") {
  const term = filter.trim().toLowerCase();
  const filtered = flights.filter(f => [f.codigo, f.ruta, f.hora, f.puerta, operationalStatusFor(f), f.tipo].join(" ").toLowerCase().includes(term));
  const activeFlights = filtered.filter(f => operationalStatusFor(f) !== "Finalizado");
  const emptyRow = `<tr><td colspan="7" data-dyn-style="color:var(--muted);padding:18px">No hay vuelos activos en este momento.</td></tr>`;
  document.getElementById("flightRows").innerHTML = activeFlights.slice(0, 4).map(f => flightRow(f)).join("") || emptyRow;
  document.getElementById("flightRowsFull").innerHTML = activeFlights.map(f => flightRow(f, true)).join("") || emptyRow;
  document.getElementById("arrivalsKpi").textContent = metrics.llegadas ?? 0;
  document.getElementById("departuresKpi").textContent = metrics.salidas ?? 0;
  document.getElementById("delayKpi").textContent = metrics.retrasados ? "14 min" : "0 min";
  renderIncomingFlights();
}

// Capacidad máxima de la simulación: con 30 vuelos activos no se autorizan operaciones nuevas.
const LIVE_FLIGHT_LIMIT = 30;

/** Solo el Administrador y la Torre de control pueden autorizar llegadas y salidas. */
function canApproveIncoming() {
  const key = actorKey();
  return key === "administrador" || key === "torre";
}

/** Cantidad de vuelos que todavía no han finalizado. */
function activeFlightCount() {
  return flights.filter(flight => operationalStatusFor(flight) !== "Finalizado").length;
}

/**
 * Intervalo entre solicitudes simuladas: de 5 minutos con el aeropuerto vacío hasta 20
 * minutos cuando se acerca al límite de vuelos activos.
 */
function liveOpsIntervalMs() {
  const ratio = Math.min(activeFlightCount() / LIVE_FLIGHT_LIMIT, 1);
  const minMinutes = 5;
  const maxMinutes = 20;
  const minutes = Math.round(minMinutes + (maxMinutes - minMinutes) * ratio);
  return minutes * 60 * 1000;
}

/** Texto con los minutos que faltan para la próxima revisión de operaciones. */
function nextOpsLabel() {
  return `${Math.round(liveOpsIntervalMs() / 60000)} min`;
}

/** Hora aleatoria entre 15 y 30 minutos a partir de ahora. */
function futureFlightTime() {
  const now = new Date();
  now.setMinutes(now.getMinutes() + randomBetween(15, 30));
  return `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
}

/** Genera un código de vuelo que no esté en uso entre vuelos, solicitudes ni cola de salidas. */
function uniqueLiveFlightCode() {
  const used = new Set([...flights.map(f => String(f.codigo || "").toUpperCase()), ...incomingFlights.map(f => String(f.codigo || "").toUpperCase()), ...departureQueue.map(f => String(f.codigo || "").toUpperCase())]);
  let code = "";
  let tries = 0;
  do {
    const airline = ["LAT", "AVA", "SKY", "JAT", "CPA", "LIM", "AER", "IBE", "AAL"][randomBetween(0, 8)];
    code = `${airline}${randomBetween(100, 999)}`;
    tries += 1;
  } while (used.has(code) && tries < 80);
  return code;
}

/** Elige al azar una ciudad nacional o internacional con su código IATA. */
function randomDestination() {
  const cities = [
    ["Cusco", "CUZ"], ["Arequipa", "AQP"], ["Trujillo", "TRU"], ["Piura", "PIU"], ["Iquitos", "IQT"],
    ["Tarapoto", "TPP"], ["Juliaca", "JUL"], ["Tacna", "TCQ"], ["Pucallpa", "PCL"], ["Chiclayo", "CIX"],
    ["Bogotá", "BOG"], ["Santiago", "SCL"], ["Madrid", "MAD"], ["Miami", "MIA"], ["Quito", "UIO"],
    ["Buenos Aires", "EZE"], ["Ciudad de México", "MEX"], ["Panamá", "PTY"], ["São Paulo", "GRU"]
  ];
  return cities[randomBetween(0, cities.length - 1)];
}

/** Crea una solicitud simulada de llegada o salida (aproximadamente 55 % llegadas) desde o hacia Lima. */
function generateFlightRequest(reason = "Rotación automática") {
  const [city, code] = randomDestination();
  const tipo = Math.random() > 0.45 ? "Llegada" : "Salida";
  const gate = generateGateCode();
  return {
    tempId: `REQ-${Date.now()}-${randomBetween(100, 999)}`,
    codigo: uniqueLiveFlightCode(),
    ruta: tipo === "Llegada" ? `${city} (${code}) - Lima (LIM)` : `Lima (LIM) - ${city} (${code})`,
    hora: futureFlightTime(),
    puerta: gate,
    estado: "Programado",
    tipo,
    motivo: reason
  };
}

/** Tiempo de escala en tierra del avión: 15, 20 o 30 minutos. */
function departureScaleMinutes(flight) {
  return [15, 20, 30][hashText(`${flight.codigo}-${flight.ruta}`) % 3];
}

/**
 * Rotación de aeronaves: cuando se confirma una llegada, agenda la salida del mismo avión
 * después de su escala. La solicitud se guarda en MySQL para no perderla al recargar.
 */
async function scheduleDepartureFromArrival(flight) {
  if (!flight || String(flight.tipo || "").toLowerCase() !== "llegada") return;
  const alreadyVisible = incomingFlights.some(item => item.sourceArrival === flight.codigo);
  const alreadyQueued = departureQueue.some(item => item.sourceArrival === flight.codigo);
  if (alreadyVisible || alreadyQueued) return;
  const [city, code] = randomDestination();
  const scale = departureScaleMinutes(flight);
  const dueAt = Date.now() + (scale * 60 * 1000);
  const request = {
    tempId: `DEP-${Date.now()}-${randomBetween(100, 999)}`,
    codigo: uniqueLiveFlightCode(),
    ruta: `Lima (LIM) - ${city} (${code})`,
    hora: formatTimeOffset(currentFlightTime(), scale),
    puerta: flight.puerta || generateGateCode(),
    estado: "Programado",
    tipo: "Salida",
    motivo: `Rotación de ${flight.codigo}: aeronave en tierra, solicita salida tras escala de ${scale} min`,
    sourceArrival: flight.codigo,
    dueAt
  };

  const response = await fetch("/api/solicitudes", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...request, origen_vuelo: flight.codigo })
  });
  if (response.ok) {
    const saved = await response.json();
    request.requestId = saved.id;
    request.tempId = `DEP-DB-${saved.id}`;
  }
  departureQueue.push(request);
  showToast(`${flight.codigo} quedó en escala. Solicitará salida a las ${request.hora}.`);
  scheduleDepartureQueueCheck();
}

/** Revisa la cola de salidas y pasa a "pendientes de autorización" las que ya cumplieron su escala. */
function checkDepartureQueue() {
  const now = Date.now();
  const ready = departureQueue.filter(item => Number(item.dueAt) <= now);
  if (!ready.length) return;
  ready.forEach(item => {
    if (!incomingFlights.some(request => request.tempId === item.tempId || request.sourceArrival === item.sourceArrival)) {
      incomingFlights.unshift(item);
    }
  });
  departureQueue = departureQueue.filter(item => Number(item.dueAt) > now);
  renderIncomingFlights();
  setView("vuelos");
  showToast(`${ready.length} solicitud${ready.length === 1 ? "" : "es"} de salida lista${ready.length === 1 ? "" : "s"} para autorización.`);
}

/** Revisa la cola de salidas ahora y luego cada 30 segundos. */
function scheduleDepartureQueueCheck() {
  if (departureQueueTimer) clearInterval(departureQueueTimer);
  departureQueueTimer = setInterval(checkDepartureQueue, 30000);
  checkDepartureQueue();
}
/**
 * Agrega una nueva solicitud pendiente. Se respetan dos límites: como máximo 3 solicitudes
 * a la vez y nunca más de LIVE_FLIGHT_LIMIT vuelos activos.
 */
function queueIncomingFlight(reason) {
  if (incomingFlights.length >= 3) return;
  if (activeFlightCount() >= LIVE_FLIGHT_LIMIT) {
    showToast(`Límite operativo alcanzado: ${LIVE_FLIGHT_LIMIT} vuelos activos. Esperando liberación de plataforma.`);
    scheduleNextLiveOps();
    return;
  }
  const request = generateFlightRequest(reason);
  incomingFlights.unshift(request);
  renderIncomingFlights();
  setView("vuelos");
  showToast(`Nueva ${request.tipo.toLowerCase()} pendiente: ${request.codigo}. Requiere autorización.`);
}

/**
 * Pinta el panel de solicitudes pendientes. Los botones Autorizar y Rechazar solo
 * aparecen para Administrador y Torre; el resto ve "Esperando Admin/Torre".
 */
function renderIncomingFlights() {
  const panel = document.getElementById("incomingPanel");
  const list = document.getElementById("incomingList");
  const count = document.getElementById("incomingCount");
  if (!panel || !list || !count) return;
  panel.classList.toggle("hidden", incomingFlights.length === 0);
  count.textContent = `${incomingFlights.length} pendiente${incomingFlights.length === 1 ? "" : "s"} · próxima revisión ${nextOpsLabel()}`;
  list.innerHTML = incomingFlights.map(flight => {
    const badge = flight.tipo === "Llegada" ? "Llegada solicitada" : "Salida solicitada";
    const approveLabel = flight.tipo === "Llegada" ? "Autorizar llegada" : "Autorizar salida";
    return `
      <div class="incoming-card">
        <div>
          <strong>${flight.codigo} <span class="badge info">${badge}</span></strong>
          <p>${flight.ruta} · Hora estimada ${flight.hora} · Puerta sugerida ${flight.puerta} · ${flight.motivo}</p>
        </div>
        <div class="incoming-actions">
          ${canApproveIncoming() ? `<button class="btn small primary" data-approve-incoming="${flight.tempId}">${approveLabel}</button><button class="btn small secondary" data-reject-incoming="${flight.tempId}">Rechazar</button>` : `<span class="badge neutral">Esperando Admin/Torre</span>`}
        </div>
      </div>
    `;
  }).join("");
}

/**
 * Marca un vuelo como Finalizado. Si era una llegada, agenda la salida de rotación;
 * si era una salida, genera una nueva solicitud para mantener el flujo de operaciones.
 */
async function markOfficialDeparture(id, reason = "Salida oficial registrada") {
  const flight = flights.find(item => item.id === Number(id));
  if (!flight || flight.estado === "Finalizado") return;
  const isArrival = String(flight.tipo || "").toLowerCase() === "llegada";
  const response = await fetch(`/api/vuelos/${flight.id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ estado: "Finalizado" })
  });
  if (!response.ok) return showToast(isArrival ? "No se pudo confirmar la llegada." : "No se pudo confirmar la salida oficial.");
  await loadData();
  const completedFlight = { ...flight, estado: "Finalizado" };
  if (isArrival) {
    await scheduleDepartureFromArrival(completedFlight);
  } else {
    showToast(`${flight.codigo} salió oficialmente. Se programará una nueva operación.`);
    queueIncomingFlight(reason);
  }
  renderAll();
}

/**
 * Autoriza una solicitud: la registra como vuelo real en MySQL y cierra la solicitud.
 * Se valida el perfil y el límite de vuelos activos antes de enviarla.
 */
async function approveIncomingFlight(tempId) {
  if (!canApproveIncoming()) return showToast("Solo Administrador o Torre de control pueden autorizar operaciones.");
  if (activeFlightCount() >= LIVE_FLIGHT_LIMIT) return showToast(`No se puede autorizar: límite de ${LIVE_FLIGHT_LIMIT} vuelos activos alcanzado.`);
  const incoming = incomingFlights.find(flight => flight.tempId === tempId);
  if (!incoming) return showToast("La solicitud ya no está disponible.");
  const response = await fetch("/api/vuelos", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      codigo: incoming.codigo,
      ruta: incoming.ruta,
      hora: incoming.hora,
      puerta: incoming.puerta,
      estado: "Programado",
      tipo: incoming.tipo
    })
  });
  const result = await response.json();
  if (!response.ok) return showToast(result.error || "No se pudo autorizar la operación.");
  if (incoming.requestId) await fetch(`/api/solicitudes/${incoming.requestId}`, { method: "DELETE" });
  incomingFlights = incomingFlights.filter(flight => flight.tempId !== tempId);
  await loadData();
  renderAll();
  showToast(`${incoming.codigo} autorizado y agregado a Vuelos en tiempo real.`);
  scheduleNextLiveOps();
}

/** Rechaza una solicitud: la marca como "Rechazada" en MySQL y la quita del panel. */
async function rejectIncomingFlight(tempId) {
  const incoming = incomingFlights.find(flight => flight.tempId === tempId);
  if (incoming?.requestId) await fetch(`/api/solicitudes/${incoming.requestId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ estado: "Rechazada" }) });
  incomingFlights = incomingFlights.filter(flight => flight.tempId !== tempId);
  renderIncomingFlights();
  showToast(incoming ? `${incoming.codigo} rechazado por torre/control.` : "Solicitud rechazada.");
  scheduleNextLiveOps();
}

/**
 * Ciclo de operaciones en vivo. Si hay capacidad, genera una solicitud nueva; si se llegó
 * al límite, libera un vuelo activo. No actúa mientras haya solicitudes sin atender.
 */
async function liveOpsTick() {
  if (!currentUser || liveOpsBusy || incomingFlights.length) return scheduleNextLiveOps();
  liveOpsBusy = true;
  try {
    if (activeFlightCount() >= LIVE_FLIGHT_LIMIT) {
      const candidates = flights.filter(f => f.estado !== "Finalizado");
      const selected = candidates[randomBetween(0, candidates.length - 1)];
      if (selected && canUse("changeFlight")) await markOfficialDeparture(selected.id, "Liberación automática por límite operativo");
    } else {
      queueIncomingFlight("Solicitud generada por programación viva del aeropuerto");
    }
  } finally {
    liveOpsBusy = false;
    scheduleNextLiveOps();
  }
}

/** Programa el próximo ciclo de operaciones según la carga actual. */
function scheduleNextLiveOps() {
  if (liveOpsTimer) clearTimeout(liveOpsTimer);
  liveOpsTimer = setTimeout(liveOpsTick, liveOpsIntervalMs());
  renderIncomingFlights();
}

/** Inicia la simulación (una sola vez por sesión): la primera solicitud llega a los 30 segundos. */
function startLiveOpsLoop() {
  if (liveOpsTimer) return;
  scheduleDepartureQueueCheck();
  setTimeout(() => {
    if (currentUser && !incomingFlights.length) queueIncomingFlight("Primera operación detectada por torre");
    scheduleNextLiveOps();
  }, 30000);
}
/** Indica si la torre ya aplicó la recomendación meteorológica. */
function towerWeatherApplied() {
  return roleActions.some(item => String(item.actor || "").toLowerCase() === "torre" && String(item.tipo || "").toUpperCase() === "TOWER_WEATHER");
}

/**
 * Datos meteorológicos simulados (viento, visibilidad y pista sugerida) según los retrasos
 * y la cantidad de vuelos activos.
 */
function towerWeatherData() {
  const delayed = flights.filter(f => f.estado === "Retrasado").length;
  const active = flights.filter(f => f.estado !== "Finalizado").length;
  const applied = towerWeatherApplied();
  return {
    applied,
    wind: applied ? "Viento 19 kt" : (delayed ? "Viento 17 kt" : "Viento 14 kt"),
    visibility: delayed > 1 ? "Visibilidad 6 km" : "Visibilidad 8 km",
    runway: active > 12 || delayed ? "Pista sugerida 01" : "Pista sugerida 02",
    note: applied ? "Recomendacion aplicada por torre: priorizar pista 01 y ajustar capacidad." : "Recomendacion pendiente: torre puede aplicar priorizacion operativa."
  };
}

/**
 * Pinta la ocupación estimada de terminales y zona de carga. Si la torre aplicó la
 * recomendación meteorológica, la ocupación baja 7 puntos y se prioriza la pista 01.
 */
function renderCapacity() {
  const activeFlights = flights.filter(f => f.estado !== "Finalizado").length;
  const delayed = flights.filter(f => f.estado === "Retrasado").length;
  const weather = towerWeatherData();
  const adjustment = weather.applied ? 7 : 0;
  const data = [
    ["Terminal T1", Math.max(45, Math.min(94, 58 + activeFlights * 2 - adjustment)), "var(--primary)"],
    ["Terminal T2 internacional", Math.max(35, Math.min(86, 48 + activeFlights - delayed * 2 - adjustment)), "var(--secondary)"],
    ["Zona de carga", Math.max(30, Math.min(78, 42 + resources.length * 2 - delayed)), "var(--blue)"]
  ];
  if (weather.applied) data.push(["Pista 01 priorizada", 100, "var(--green)"]);
  document.getElementById("capacityList").innerHTML = data.map(([name, value, color]) => `
    <div class="bar-row">
      <div class="bar-label"><span>${name}</span><span>${value}%</span></div>
      <div class="bar"><span data-dyn-style="width:${value}%;background:${color}"></span></div>
    </div>
  `).join("") + (weather.applied ? `<div class="alert" data-dyn-style="margin-top:14px"><strong>Recomendacion meteorologica activa</strong><p>${escapeHtml(weather.note)}</p></div>` : "");
}
/** Agrupa los vuelos por turno: mañana (antes de las 15:00), tarde (15:00-18:59) y noche. */
function renderProgramacion() {
  const groups = {
    morningList: flights.filter(f => parseInt(f.hora) < 15),
    afternoonList: flights.filter(f => parseInt(f.hora) >= 15 && parseInt(f.hora) < 19),
    nightList: flights.filter(f => parseInt(f.hora) >= 19)
  };
  Object.entries(groups).forEach(([id, list]) => {
    document.getElementById(id).innerHTML = (list.length ? list : [{ codigo: "Sin vuelos", ruta: "No hay operaciones asignadas", estado: "Programado", puerta: "-", hora: "-" }]).map(f => `
      <div class="alert"><strong>${f.codigo} <span class="badge ${statusClass[f.estado] || "neutral"}">${f.estado}</span></strong><p>${f.ruta} · ${f.hora} · Puerta ${f.puerta}</p></div>
    `).join("");
  });
}

/** Pinta las tareas activas del turno y la asignación de pistas y puertas a los vuelos. */
function renderActiveProgramacion() {
  const activeTasks = [
    ["Embarque de pasajeros", flights[1]?.codigo || "AVA240", "Puerta A-04", "En progreso", "warn"],
    ["Inspeccion de pista", "Pista 01", "Torre + operaciones", "Disponible", "ok"],
    ["Abastecimiento de combustible", flights[2]?.codigo || "AAL982", "Plataforma B-02", "Prioridad alta", "bad"],
    ["Limpieza de cabina", flights[3]?.codigo || "LAT4412", "Posicion C-08", "Asignado", "info"],
    ["Control documental", flights[0]?.codigo || "IBE3421", "Mostrador internacional", "Validado", "ok"],
    ["Revision meteorologica", "Zona norte", "Supervisor de turno", "Observacion", "warn"]
  ];
  document.getElementById("activeProgramList").innerHTML = activeTasks.map(([title, code, place, state, cls]) => `
    <div class="alert"><strong>${title} <span class="badge ${cls}">${state}</span></strong><p>${code} · ${place} · Actualizado hace ${randomBetween(1, 8)} min</p></div>
  `).join("");

  const assignments = flights.slice(0, 6).map((flight, index) => ({
    time: flight.hora,
    resource: index % 2 ? "Pista 02 / Puerta " + flight.puerta : "Pista 01 / Puerta " + flight.puerta,
    detail: `${flight.codigo} · ${flight.tipo} · ${flight.estado}`
  }));
  document.getElementById("resourceScheduleList").innerHTML = assignments.map(item => `
    <div class="alert"><strong>${item.time} <span class="badge neutral">Programado</span></strong><p>${item.resource} · ${item.detail}</p></div>
  `).join("");
}


/**
 * Envía los vuelos activos al radar de superficie (iframe) con postMessage,
 * restringido al mismo origen para que ningún otro sitio reciba los datos.
 */
function syncTowerSimulator() {
  const frame = document.getElementById("towerSimulatorFrame");
  if (!frame?.contentWindow) return;
  const payload = flights
    .filter(flight => operationalStatusFor(flight) !== "Finalizado")
    .map(flight => ({
      id: flight.id,
      codigo: flight.codigo,
      ruta: flight.ruta,
      hora: flight.hora,
      puerta: flight.puerta,
      estado: operationalStatusFor(flight),
      tipo: flight.tipo
    }));
  frame.contentWindow.postMessage({
    type: "AEROCONTROL_FLIGHTS", flights: payload
  }, location.origin);
}
/** Vuelve a pedir los vuelos a la API y actualiza tablas y radar (se ejecuta cada 15 s). */
async function refreshTowerSource() {
  if (!currentUser) return;
  try {
    const response = await fetch("/api/vuelos", { cache: "no-store" });
    if (!response.ok) return;
    flights = await response.json();
    renderFlights(document.getElementById("globalSearch").value);
    renderTraffic();
  } catch (error) {
    console.warn("No se pudo refrescar la fuente del radar", error);
  }
}
// Mensajes que llegan del radar. Solo se aceptan si vienen del iframe propio y del mismo origen:
// aviso de radar listo, alto del contenido y contadores de pista y plataforma.
window.addEventListener("message", event => {
  const frame = document.getElementById("towerSimulatorFrame");
  if (event.source !== frame?.contentWindow || event.origin !== location.origin) return;
  if (event.data?.type === "AEROCONTROL_SURFACE_READY") syncTowerSimulator();
  if (event.data?.type === "AEROCONTROL_SURFACE_HEIGHT") {
    const height = Number(event.data.height);
    if (Number.isFinite(height)) frame.style.height = `${Math.max(600, Math.min(1600, height))}px`;
  }
  if (event.data?.type !== "AEROCONTROL_SURFACE_STATUS" || event.data.source !== "system") return;
  const stats = event.data.stats;
  if (!stats || !Number.isInteger(stats.runway) || !Number.isInteger(stats.stands)) return;
  document.getElementById("runwayStat").textContent = Math.max(0, stats.runway);
  document.getElementById("platformStat").textContent = Math.max(0, stats.stands);
});
/** Pinta la vista de tráfico (retrasos y lista de seguimiento) y sincroniza el radar. */
function renderTraffic() {
  const runwayStat = document.getElementById("runwayStat");
  const platformStat = document.getElementById("platformStat");
  const trafficDelayStat = document.getElementById("trafficDelayStat");
  const trafficList = document.getElementById("trafficList");
  if (!runwayStat || !platformStat || !trafficDelayStat || !trafficList) return;
  trafficDelayStat.textContent = flights.filter(f => operationalStatusFor(f) === "Retrasado").length;
  trafficList.innerHTML = flights.filter(f => operationalStatusFor(f) !== "Finalizado").slice(0, 8).map(f => `
    <div class="alert"><strong>${f.codigo} <span class="badge ${statusClass[operationalStatusFor(f)] || "neutral"}">${operationalStatusFor(f)}</span></strong><p>${f.ruta} · ${f.tipo} · Puerta ${f.puerta}. Seguimiento activo desde torre.</p></div>
  `).join("");
  syncTowerSimulator();
}

/**
 * Pinta pistas, puertas y equipos agrupados por tipo. Si la API no devolvió recursos se
 * muestran datos de contingencia sin edición. Cada tipo solo ofrece los estados que le corresponden.
 */
function renderResources() {
  const source = resources.length ? resources : [
    { id: 0, tipo: "Pista", codigo: "Pista 01", estado: "Disponible", detalle: "Habilitada para llegadas y salidas programadas." },
    { id: 0, tipo: "Pista", codigo: "Pista 02", estado: "En observación", detalle: "Posible restricción meteorológica. Revisión de torre pendiente." },
    { id: 0, tipo: "Puerta", codigo: "A-04", estado: "Embarque", detalle: "Asignada a vuelo AVA240 con embarque activo." },
    { id: 0, tipo: "Puerta", codigo: "B-02", estado: "Retrasado", detalle: "Asignada a vuelo AAL982 por demora operativa." },
    { id: 0, tipo: "Soporte", codigo: "Equipo GSE-01", estado: "Disponible", detalle: "Equipo terrestre disponible para asistencia de aeronaves." },
    { id: 0, tipo: "Soporte", codigo: "Bus PB-02", estado: "Mantenimiento", detalle: "Unidad en revisión preventiva antes del siguiente turno." }
  ];
  const groups = source.reduce((acc, resource) => {
    const type = resource.tipo || "Recurso";
    if (!acc[type]) acc[type] = [];
    acc[type].push(resource);
    return acc;
  }, {});
  const RESOURCE_STATES_BY_TYPE = {
    "Pista": ["Disponible", "Ocupada", "En observación", "Mantenimiento"],
    "Puerta": ["Disponible", "Embarque", "Ocupada", "Retrasado", "Mantenimiento"],
    "Soporte": ["Disponible", "Ocupada", "Mantenimiento"]
  };
  const DEFAULT_RESOURCE_STATES = ["Disponible", "Ocupada", "En observación", "Mantenimiento"];
  document.getElementById("resourcesGrid").innerHTML = Object.entries(groups).map(([title, items]) => `
    <div class="panel">
      <div class="panel-head"><h3>${title}</h3><span class="badge neutral">${items.length} recursos</span></div>
      <div class="panel-body stack">
        ${items.map(resource => {
          const ok = resource.estado === "Disponible" || resource.estado === "Libre";
          const warn = resource.estado === "Embarque" || resource.estado === "Ocupada" || resource.estado === "En observación";
          const cls = ok ? "ok" : warn ? "warn" : "bad";
          const editable = Number(resource.id) > 0 && canUse("updateResource");
          const validStates = RESOURCE_STATES_BY_TYPE[resource.tipo] || DEFAULT_RESOURCE_STATES;
          const stateOptions = validStates.includes(resource.estado) ? validStates : [resource.estado, ...validStates];
          return `<div class="alert">
            <strong>${resource.codigo} <span class="badge ${cls}">${resource.estado}</span></strong>
            <p>${resource.detalle}</p>
            <div class="resource-actions">
              <select data-resource-state="${resource.id}" ${editable ? "" : "disabled"}>
                ${stateOptions.map(state => `<option ${state === resource.estado ? "selected" : ""}>${state}</option>`).join("")}
              </select>
              <button class="btn small secondary" data-save-resource="${resource.id}" ${editable ? "" : "disabled"}>Guardar</button>
            </div>
          </div>`;
        }).join("")}
      </div>
    </div>
  `).join("");
}

// Tipos de reporte disponibles en el editor.
const reportTypeOptions = [
  "Operacional",
  "Incidencias operativas",
  "Recursos aeroportuarios",
  "Puntualidad",
  "Auditoría del sistema",
  "Disponibilidad operacional",
  "Seguridad y accesos",
  "Capacidad de terminal",
  "Programación operativa",
  "Control de tráfico aéreo"
];



// Títulos sugeridos para cada tipo de reporte.
const reportTitleOptions = {
  "Operacional": ["Reporte diario de vuelos", "Resumen operativo por turno", "Estado general de operaciones", "Consolidado de llegadas y salidas"],
  "Incidencias operativas": ["Reporte de incidencias abiertas", "Seguimiento de incidencias críticas", "Incidencias por prioridad y responsable", "Cierre de incidencias operativas"],
  "Recursos aeroportuarios": ["Disponibilidad de pistas y puertas", "Asignación de recursos aeroportuarios", "Uso de posiciones de plataforma", "Estado de soporte terrestre"],
  "Puntualidad": ["Reporte de puntualidad operacional", "Demoras promedio por vuelo", "Cumplimiento de horarios programados", "Análisis de retrasos por operación"],
  "Auditoría del sistema": ["Reporte de acciones auditadas", "Historial de cambios del sistema", "Trazabilidad de usuarios y roles", "Control de bitácora operativa"],
  "Disponibilidad operacional": ["Reporte de disponibilidad del sistema", "Continuidad de servicios aeroportuarios", "Estado de operación de terminal", "Indicadores de disponibilidad diaria"],
  "Seguridad y accesos": ["Reporte de seguridad y accesos", "Control de accesos no autorizados", "Validación de roles operativos", "Eventos críticos de seguridad"],
  "Capacidad de terminal": ["Reporte de capacidad de terminal", "Ocupación de terminales", "Flujo de pasajeros y operaciones", "Capacidad disponible por zona"],
  "Programación operativa": ["Reporte de programación operativa", "Actividades programadas por turno", "Planificación de vuelos y recursos", "Cumplimiento de programación diaria"],
  "Control de tráfico aéreo": ["Reporte de tráfico aéreo activo", "Movimientos en pista y plataforma", "Seguimiento de aproximaciones y salidas", "Coordinación con torre de control"]
};

/** Títulos del tipo elegido. Si el reporte tiene un título propio, se conserva al inicio de la lista. */
function reportTitleOptionsFor(type, selected = "") {
  const list = reportTitleOptions[type] || ["Reporte operacional general"];
  return selected && !list.includes(selected) ? [selected, ...list] : list;
}

/** Contenido sugerido del reporte, calculado con los datos actuales de vuelos, incidencias y recursos. */
function reportDescriptionFor(type, title) {
  const active = flights.filter(f => f.estado !== "Finalizado").length;
  const completed = flights.filter(f => f.estado === "Finalizado").length;
  const delayed = flights.filter(f => f.estado === "Retrasado").length;
  const openIncidents = metrics.incidencias ?? alerts.length ?? 0;
  const availableResources = resources.filter(r => r.estado === "Disponible" || r.estado === "Libre").length;
  const totalResources = resources.length || 1;
  if (/incidencia/i.test(type)) return openIncidents + " incidencias abiertas para revisión, atención y cierre por responsable.";
  if (/recurso/i.test(type)) return availableResources + " de " + totalResources + " recursos disponibles entre pistas, puertas, posiciones y soporte.";
  if (/puntualidad|tráfico|trafico/i.test(type)) return active + " vuelos activos, " + delayed + " con retraso y seguimiento desde torre de control.";
  if (/auditor/i.test(type)) return (metrics.auditadas ?? 246) + " acciones auditadas con trazabilidad en bitácora.";
  if (/disponibilidad|capacidad/i.test(type)) return "Disponibilidad operacional estimada en 99.3% con monitoreo de terminal y servicios críticos.";
  if (/seguridad|acceso/i.test(type)) return "Accesos, roles y acciones críticas revisadas para continuidad segura de la operación.";
  if (/programación|programacion/i.test(type)) return active + " operaciones activas consideradas dentro de la programación del turno.";
  return flights.length + " vuelos monitoreados, " + completed + " finalizados y " + delayed + " con retraso.";
}

/** Color del badge según el tipo de reporte. */
function reportBadgeClass(type) {
  if (/incidencia|riesgo|seguridad|acceso/i.test(type)) return "warn";
  if (/auditor/i.test(type)) return "neutral";
  if (/tráfico|trafico|puntualidad|capacidad/i.test(type)) return "info";
  return "ok";
}

/** Reportes base que se muestran mientras MySQL todavía no tiene reportes guardados. */
function getReportItems() {
  const today = new Date().toLocaleDateString("es-PE", { day: "2-digit", month: "short", year: "numeric" });
  const completed = flights.filter(f => f.estado === "Finalizado").length;
  const delayed = flights.filter(f => f.estado === "Retrasado").length;
  const openIncidents = metrics.incidencias ?? alerts.length ?? 0;
  const availableResources = resources.filter(r => r.estado === "Disponible" || r.estado === "Libre").length;
  const totalResources = resources.length || 1;

  return [
    { title: "Reporte diario de vuelos", desc: `${flights.length} vuelos monitoreados, ${completed || 4} finalizados y ${delayed} con retraso.`, type: "Operacional", date: today },
    { title: "Reporte de incidencias operativas", desc: `${openIncidents} incidencias abiertas con seguimiento por prioridad y responsable.`, type: "Incidencias operativas", date: today },
    { title: "Reporte de recursos aeroportuarios", desc: `${availableResources} de ${totalResources} recursos disponibles entre pistas, puertas y posiciones.`, type: "Recursos aeroportuarios", date: today },
    { title: "Reporte de puntualidad", desc: `Retraso promedio de ${metrics.retrasoPromedio ?? 14} minutos en operaciones activas.`, type: "Puntualidad", date: today },
    { title: "Reporte de auditoría del sistema", desc: `${metrics.auditadas ?? 246} acciones registradas en bitácora para trazabilidad.`, type: "Auditoría del sistema", date: today },
    { title: "Reporte de disponibilidad", desc: "Disponibilidad estimada del sistema: 99.3% durante la jornada operativa.", type: "Disponibilidad operacional", date: today }
  ];
}

/** Identificador estable del reporte: su id o la combinación tipo|título|fecha. */
function reportIdentity(report) {
  return String(report.id || `${report.type || ""}|${report.title || ""}|${report.date || ""}`);
}

/** Convierte un reporte de la API (campos en español) al formato que usa la interfaz. */
function normalizeReportFromApi(report) {
  const dateInput = report.fecha_generacion || report.dateInput || new Date().toISOString().slice(0, 10);
  return {
    id: report.id,
    type: report.tipo || report.type || "Operacional",
    title: report.titulo || report.title || "Reporte operacional",
    desc: report.contenido || report.desc || "Reporte generado desde AeroControl Ops.",
    dateInput,
    date: formatReportDate(dateInput),
    source: report.id ? "mysql" : (report.source || "base"),
    key: String(report.id || `${report.tipo || report.type}|${report.titulo || report.title}|${dateInput}`)
  };
}

/** Reportes a mostrar: los de MySQL si existen; si no, los reportes base. */
function getAllReportItems() {
  if (generatedReports.length) return generatedReports.map(normalizeReportFromApi);
  return getReportItems().map((report, baseIndex) => ({ ...report, source: "base", baseIndex, key: reportIdentity(report) }));
}

/** Elimina un reporte. Si está en MySQL se hace la eliminación lógica en el servidor. */
async function deleteReport(id) {
  if (!canUse("generateReport")) return showToast("Tu perfil no puede eliminar reportes.");
  const index = Number(id);
  const report = getAllReportItems()[index];
  if (!report) return showToast("Reporte no encontrado.");

  if (report.id) {
    const response = await fetch(`/api/reportes/${report.id}`, { method: "DELETE" });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) return showToast(result.error || "No se pudo eliminar el reporte en MySQL.");
    await loadData();
  } else {
    generatedReports = generatedReports.filter((_, itemIndex) => itemIndex !== index);
  }

  renderReports();
  showToast(`Reporte eliminado: ${report.title}`);
}

/** Pinta los indicadores de la vista Reportes y la lista de reportes con sus acciones. */
function renderReports() {
  const completed = flights.filter(f => f.estado === "Finalizado").length;
  const openIncidents = metrics.incidencias ?? alerts.length ?? 0;
  document.getElementById("incidentKpi").textContent = openIncidents;
  document.getElementById("alertCount").textContent = openIncidents;
  document.getElementById("doneKpi").textContent = completed || 91;
  document.getElementById("closedKpi").textContent = Math.max(18, alerts.filter(a => a.estado === "Cerrada").length);
  document.getElementById("auditKpi").textContent = metrics.auditadas ?? 246;

  const items = getAllReportItems().map((base, index) => ({ ...base, ...(reportEdits[index] || {}) }));
  const list = document.getElementById("reportList");
  list.innerHTML = items.map((report, index) => {
    const badgeClass = reportBadgeClass(report.type);
    return `
      <div class="alert report-card" data-report-card="${index}">
        <div class="report-card-head">
          <strong>${escapeHtml(report.title)} <span class="badge ${badgeClass}">${escapeHtml(report.type)}</span></strong>
          ${canUse("generateReport") ? `<span data-dyn-style="display:flex;gap:8px;align-items:center"><button class="btn small secondary" data-edit-report="${index}">Editar reporte</button><button class="btn small secondary" data-delete-report="${index}">Eliminar reporte</button></span>` : ""}
        </div>
        <p>${escapeHtml(report.desc)}</p>
        <small>Generado: ${escapeHtml(report.date)} · Fuente: vuelos, recursos, incidencias y bitácora.</small>
      </div>
    `;
  }).join("");
}

/** Devuelve la fecha en formato AAAA-MM-DD para un input date; si no es válida, la de hoy. */
function toDateInputValue(dateText) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(dateText || ""))) return dateText;
  return new Date().toISOString().slice(0, 10);
}

/** Formatea una fecha AAAA-MM-DD en español de Perú (por ejemplo, 28 nov. 2026). */
function formatReportDate(dateValue) {
  if (!dateValue) return new Date().toLocaleDateString("es-PE", { day: "2-digit", month: "short", year: "numeric" });
  const parsed = new Date(`${dateValue}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) return dateValue;
  return parsed.toLocaleDateString("es-PE", { day: "2-digit", month: "short", year: "numeric" });
}

/** Cierra el editor de reportes. */
function closeReportEditor() {
  document.getElementById("reportEditorBackdrop")?.remove();
}

/** Abre el editor para generar un reporte nuevo con valores sugeridos. */
function createReport() {
  if (!canUse("generateReport")) return showToast("Tu perfil no puede generar reportes.");
  const type = reportTypeOptions[0];
  const title = reportTitleOptionsFor(type)[0];
  openReportEditor({
    mode: "create",
    index: null,
    current: {
      type,
      title,
      desc: reportDescriptionFor(type, title),
      dateInput: new Date().toISOString().slice(0, 10),
      date: formatReportDate(new Date().toISOString().slice(0, 10))
    }
  });
}

/** Abre el editor con los datos del reporte seleccionado. */
function editReport(id) {
  if (!canUse("generateReport")) return showToast("Tu perfil no puede editar reportes.");
  const index = Number(id);
  const base = getAllReportItems()[index];
  if (!base) return showToast("Reporte no encontrado.");
  const current = { ...base, ...(reportEdits[index] || {}) };
  current.dateInput = current.dateInput || reportEdits[index]?.dateInput || toDateInputValue(current.date);
  openReportEditor({ mode: "edit", index, current });
}

/**
 * Construye el editor de reportes (diálogo modal). Al cambiar el tipo o el título se
 * recalcula el contenido sugerido; al guardar se envía a MySQL (POST crea, PATCH edita).
 */
function openReportEditor({ mode, index, current }) {
  const isCreate = mode === "create";
  const currentDateInput = current.dateInput || toDateInputValue(current.date);
  closeReportEditor();
  const backdrop = document.createElement("div");
  backdrop.className = "report-edit-backdrop";
  backdrop.id = "reportEditorBackdrop";
  backdrop.innerHTML = `
    <div class="report-edit-panel" role="dialog" aria-modal="true" aria-labelledby="reportEditTitle">
      <div class="report-edit-head">
        <h3 id="reportEditTitle">${isCreate ? "Generar reporte operacional" : "Editar reporte operacional"}</h3>
        <button class="btn small secondary" type="button" data-close-report-editor>Cerrar</button>
      </div>
      <form class="report-edit-body" id="reportEditForm">
        <div class="report-edit-grid">
          <label>Tipo de reporte
            <select id="reportEditType">
              ${reportTypeOptions.map(type => `<option value="${escapeHtml(type)}" ${type === current.type ? "selected" : ""}>${escapeHtml(type)}</option>`).join("")}
            </select>
          </label>
          <label>Fecha de generación
            <input id="reportEditDate" type="date" value="${escapeHtml(currentDateInput)}">
          </label>
        </div>
        <label>Título del reporte
          <select id="reportEditTitleInput">
            ${reportTitleOptionsFor(current.type, current.title).map(title => `<option value="${escapeHtml(title)}" ${title === current.title ? "selected" : ""}>${escapeHtml(title)}</option>`).join("")}
          </select>
        </label>
        <label>Contenido del reporte
          <textarea id="reportEditDesc" required>${escapeHtml(current.desc)}</textarea>
        </label>
        <div class="report-source-box">
          <strong>Fuente automática:</strong> vuelos, recursos, incidencias y bitácora. Esta fuente no se modifica manualmente.
        </div>
        <div class="actions">
          <button class="btn primary" type="submit">${isCreate ? "Crear reporte" : "Guardar reporte"}</button>
          <button class="btn secondary" type="button" data-close-report-editor>Cancelar</button>
        </div>
      </form>
    </div>
  `;
  document.body.appendChild(backdrop);

  backdrop.addEventListener("click", event => {
    if (event.target === backdrop || event.target.closest("[data-close-report-editor]")) closeReportEditor();
  });

  document.getElementById("reportEditType").addEventListener("change", event => {
    const titleSelect = document.getElementById("reportEditTitleInput");
    titleSelect.innerHTML = reportTitleOptionsFor(event.target.value).map(title => `<option value="${escapeHtml(title)}">${escapeHtml(title)}</option>`).join("");
    document.getElementById("reportEditDesc").value = reportDescriptionFor(event.target.value, titleSelect.value);
  });

  document.getElementById("reportEditTitleInput").addEventListener("change", event => {
    const type = document.getElementById("reportEditType").value;
    document.getElementById("reportEditDesc").value = reportDescriptionFor(type, event.target.value);
  });

  document.getElementById("reportEditForm").addEventListener("submit", async event => {
    event.preventDefault();
    const dateInput = document.getElementById("reportEditDate").value;
    const data = {
      tipo: document.getElementById("reportEditType").value,
      titulo: document.getElementById("reportEditTitleInput").value.trim() || current.title,
      contenido: document.getElementById("reportEditDesc").value.trim() || current.desc,
      fecha_generacion: dateInput
    };
    const reportId = current.id;
    const response = await fetch(isCreate ? "/api/reportes" : `/api/reportes/${reportId}`, {
      method: isCreate ? "POST" : "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) return showToast(result.error || "No se pudo guardar el reporte en MySQL.");
    await loadData();
    closeReportEditor();
    renderReports();
    showToast(isCreate ? "Reporte creado y guardado en MySQL." : "Reporte actualizado en MySQL.");
  });
}
/** Solo el perfil Administrador puede consultar y modificar usuarios. */
function canManageUsers() {
  return actorKey() === "administrador";
}

/**
 * Pinta la lista de usuarios con el interruptor Enable (pedido en la T2). El interruptor
 * se deshabilita para la propia cuenta, porque nadie puede deshabilitarse a sí mismo.
 */
function renderUsers() {
  const container = document.getElementById("usersList");
  if (!container) return;

  if (!users.length) {
    container.innerHTML = `
      <div class="alert">
        <strong>Sin usuarios cargados</strong>
        <p>Presiona actualizar para consultar usuarios desde MySQL.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = users.map(user => {
    const editable = canManageUsers();
    const enabled = user.habilitado !== false && Number(user.habilitado) !== 0;
    const isCurrentUser = Number(user.id) === Number(currentUser?.id);
    return `
      <div class="alert">
        <div class="user-state-row">
          <strong>${escapeHtml(user.nombre)} ${escapeHtml(user.apellido)} <span class="badge neutral">${escapeHtml(user.rol)}</span></strong>
          <span class="badge ${enabled ? "ok" : "bad"}">${enabled ? "Habilitado" : "Deshabilitado"}</span>
        </div>
        <p>DNI: ${escapeHtml(user.dni)} · Área: ${escapeHtml(user.area)} · ${escapeHtml(user.correo)}</p>
        <div class="user-state-row">
          <label class="account-toggle" title="${isCurrentUser ? "No puedes deshabilitar tu propia sesión" : "Habilitar o deshabilitar acceso"}">
            <input type="checkbox" data-toggle-user="${user.id}" ${enabled ? "checked" : ""} ${!editable || isCurrentUser ? "disabled" : ""}>
            <span class="toggle-track" aria-hidden="true"></span>
            <span>Enable</span>
          </label>
          ${editable ? `<button class="btn small primary" data-edit-user="${user.id}">Editar usuario</button>` : ""}
        </div>
      </div>
    `;
  }).join("");

  if (!canManageUsers()) {
    container.innerHTML += `
      <div class="alert">
        <strong>Gestión restringida</strong>
        <p>Solo el Administrador del sistema puede consultar o modificar cuentas de usuario.</p>
      </div>
    `;
  }
}

/** Carga los usuarios desde la API; para perfiles sin permiso deja la lista vacía. */
async function loadUsers() {
  if (!canManageUsers()) {
    users = [];
    renderUsers();
    return;
  }
  const response = await fetch("/api/usuarios");
  if (!response.ok) {
    users = [];
    renderUsers();
    return;
  }
  users = await response.json();
  renderUsers();
}

/** Edita los datos de un usuario con cuadros de diálogo y los guarda en la API. */
async function editUser(id) {
  if (!canManageUsers()) return showToast("Tu perfil no puede modificar usuarios.");
  const user = users.find(item => item.id === Number(id));
  if (!user) return showToast("Usuario no encontrado.");

  const nombre = prompt("Nombre:", user.nombre);
  if (nombre === null) return;
  const apellido = prompt("Apellido:", user.apellido);
  if (apellido === null) return;
  const celular = prompt("Celular:", user.celular);
  if (celular === null) return;
  const correo = prompt("Correo:", user.correo);
  if (correo === null) return;
  const rol = prompt("Rol: Operador, Supervisor o Administrador", user.rol);
  if (rol === null) return;
  const area = prompt("Área:", user.area);
  if (area === null) return;

  const response = await fetch(`/api/usuarios/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      nombre: nombre.trim(),
      apellido: apellido.trim(),
      celular: celular.trim(),
      correo: correo.trim(),
      rol: rol.trim(),
      area: area.trim(),
      habilitado: user.habilitado !== false
    })
  });
  const result = await response.json();
  if (!response.ok) return showToast(result.error || "No se pudo actualizar el usuario.");
  await loadUsers();
  showToast(`Usuario ${result.nombre} ${result.apellido} actualizado.`);
}

/**
 * Habilita o deshabilita el acceso de un usuario. Al deshabilitarlo, el servidor cierra
 * sus sesiones abiertas al instante. Si falla, se recarga la lista para revertir el interruptor.
 */
async function setUserEnabled(id, enabled) {
  if (!canManageUsers()) return showToast("Tu perfil no puede cambiar el acceso de usuarios.");
  const user = users.find(item => item.id === Number(id));
  if (!user) return showToast("Usuario no encontrado.");

  const response = await fetch(`/api/usuarios/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      nombre: user.nombre,
      apellido: user.apellido,
      celular: user.celular,
      correo: user.correo,
      rol: user.rol,
      area: user.area,
      habilitado: enabled
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    await loadUsers();
    return showToast(result.error || "No se pudo cambiar el acceso del usuario.");
  }
  await loadUsers();
  showToast(`${result.nombre} ${result.apellido}: acceso ${result.habilitado ? "habilitado" : "deshabilitado"}.`);
}


// Mensajes predefinidos de la torre para la comunicación con las aeronaves.
const towerMessageOptions = [
  "Confirme posición y nivel de vuelo actual.",
  "Reporte motivo de demora y tiempo estimado de recuperación.",
  "Mantenga patrón de espera hasta nueva autorización.",
  "Autorizado a continuar ruta programada.",
  "Prioridad de aproximación aprobada por torre.",
  "Confirme combustible disponible y condición operacional.",
  "Proceda a puerta asignada y mantenga comunicación activa.",
  "Espere separación por tráfico en pista principal."
];

/** Respuesta simulada del piloto según el mensaje de la torre y el estado del vuelo. */
function pilotResponseFor(flight, message) {
  const status = operationalStatusFor(flight);
  const detail = buildFlightDetails(flight);
  const base = `${flight.codigo} confirma recepción. Ruta ${detail.route.fromCode}-${detail.route.toCode}.`;
  if (message.includes("demora")) {
    return `${base} Demora reportada por ${detail.delayReason}; estimamos normalizar operación hacia ${detail.estimated}.`;
  }
  if (message.includes("patrón")) {
    return `${base} Mantendremos espera segura, altitud ${detail.altitude}, velocidad ${detail.speed}. Solicitamos nueva instrucción en 5 minutos.`;
  }
  if (message.includes("combustible")) {
    return `${base} Combustible dentro de margen operacional, aeronave ${detail.aircraft}, squawk ${detail.squawk}.`;
  }
  if (message.includes("puerta")) {
    return `${base} Procedemos a ${flight.puerta}. Estado actual: ${status}.`;
  }
  if (message.includes("Prioridad")) {
    return `${base} Prioridad recibida. Coordinamos descenso y aproximación con control.`;
  }
  if (message.includes("Autorizado")) {
    return `${base} Continuamos ruta programada. Llegada estimada ${detail.estimated}.`;
  }
  if (message.includes("separación")) {
    return `${base} Reducimos velocidad y mantenemos separación. Causa probable: ${detail.delayReason}.`;
  }
  return `${base} Posición operacional actual: ${status}; salida ${detail.scheduled}, llegada estimada ${detail.estimated}.`;
}

/** Cierra el modal de comunicación torre-avión. */
function closeFlightComms() {
  document.getElementById("flightCommsModal")?.remove();
}

/** Abre la comunicación torre-avión: el usuario elige un mensaje y ve la respuesta del piloto. */
function openFlightComms(id) {
  const flight = flights.find(item => item.id === Number(id));
  if (!flight) return showToast("No se encontró el vuelo para comunicación.");
  closeFlightComms();
  const detail = buildFlightDetails(flight);
  const status = operationalStatusFor(flight);
  const defaultMessage = status === "Retrasado" ? towerMessageOptions[1] : towerMessageOptions[0];
  const backdrop = document.createElement("div");
  backdrop.id = "flightCommsModal";
  backdrop.className = "report-edit-backdrop";
  backdrop.innerHTML = `
    <div class="report-edit-panel comms-panel" role="dialog" aria-modal="true" aria-labelledby="flightCommsTitle">
      <div class="report-edit-head">
        <div>
          <h3 id="flightCommsTitle">Comunicación torre - avión</h3>
          <p data-dyn-style="margin:4px 0 0;color:var(--muted);font-size:13px">${escapeHtml(flight.codigo)} · ${escapeHtml(flight.ruta)}</p>
        </div>
        <button class="btn small secondary" type="button" data-close-flight-comms>Cerrar</button>
      </div>
      <div class="report-edit-body">
        <div class="comms-summary">
          <div><span>Estado</span><strong>${escapeHtml(status)}</strong></div>
          <div><span>Salida</span><strong>${escapeHtml(detail.scheduled)}</strong></div>
          <div><span>Llegada estimada</span><strong>${escapeHtml(detail.estimated)}</strong></div>
          <div><span>Puerta</span><strong>${escapeHtml(flight.puerta)}</strong></div>
        </div>
        <label>Mensaje de torre
          <select id="towerMessageSelect">
            ${towerMessageOptions.map(option => `<option value="${escapeHtml(option)}" ${option === defaultMessage ? "selected" : ""}>${escapeHtml(option)}</option>`).join("")}
          </select>
        </label>
        <div class="comms-thread">
          <div class="comms-bubble tower" id="towerMessageBubble">Torre: ${escapeHtml(defaultMessage)}</div>
          <div class="comms-bubble aircraft" id="aircraftResponseBubble">Avión: ${escapeHtml(pilotResponseFor(flight, defaultMessage))}</div>
        </div>
        <div class="report-source-box"><strong>Observación operacional:</strong> ${escapeHtml(detail.delayReason)}. Esta comunicación ayuda a torre, administrador y supervisión a tomar decisiones rápidas.</div>
        <div data-dyn-style="display:flex;justify-content:flex-end;gap:10px">
          <button class="btn secondary" type="button" data-close-flight-comms>Cancelar</button>
          <button class="btn primary" type="button" data-send-flight-comms="${flight.id}">Enviar comunicación</button>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(backdrop);
  const select = document.getElementById("towerMessageSelect");
  select.addEventListener("change", () => {
    document.getElementById("towerMessageBubble").textContent = `Torre: ${select.value}`;
    document.getElementById("aircraftResponseBubble").textContent = `Avión: ${pilotResponseFor(flight, select.value)}`;
  });
}


/** Últimas 5 acciones registradas por un perfil. */
function recentRoleActions(actor = actorKey()) {
  return roleActions.filter(item => String(item.actor || "").toLowerCase() === actor).slice(0, 5);
}

/**
 * Registra una acción de las herramientas de rol en el servidor y recarga la lista.
 * El servidor ignora el rol enviado por el cliente y usa el de la sesión.
 */
async function logRoleAction(tipo, detalle, datos = {}) {
  const response = await fetch("/api/role-tools", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ actor: actorKey(), tipo, detalle, datos })
  });
  if (!response.ok) throw new Error("No se pudo registrar la accion del rol");
  roleActions = await fetch("/api/role-tools").then(response => response.ok ? response.json() : []);
}

/** HTML con las acciones recientes de un perfil y su hora. */
function roleToolRecentHtml(actor = actorKey()) {
  const rows = recentRoleActions(actor);
  if (!rows.length) return '<p>Aun no hay acciones recientes para este rol.</p>';
  return rows.map(item => `<div class="timeline-item"><span>${escapeHtml(item.detalle)}</span><strong>${new Date(item.creado_en).toLocaleTimeString("es-PE", { hour: "2-digit", minute: "2-digit" })}</strong></div>`).join("");
}

/**
 * Detección automática de conflictos (Safety): crítico si dos vuelos activos comparten
 * puerta, precaución si hay un vuelo retrasado y normal en otro caso.
 */
function towerConflictState() {
  const active = flights.filter(f => f.estado !== "Finalizado");
  const sameGate = active.find((flight, index) => active.some((other, otherIndex) => otherIndex !== index && other.puerta === flight.puerta));
  if (sameGate) return { level: "Critico", badge: "bad", text: `Alerta automatica: posible cruce operativo en ${sameGate.puerta} con ${sameGate.codigo}.`, action: "Separar secuencia y validar autorizacion de torre." };
  const delayed = active.find(f => f.estado === "Retrasado");
  if (delayed) return { level: "Precaucion", badge: "warn", text: `Vigilar separacion: ${delayed.codigo} reporta retraso en ${delayed.ruta}.`, action: "Mantener comunicacion y actualizar ETA." };
  return { level: "Normal", badge: "ok", text: "Sin conflicto critico detectado. Separacion operacional estable.", action: "Continuar monitoreo automatico." };
}

/** Texto resumido del estado de conflictos para la herramienta de torre. */
function conflictSummary() {
  return towerConflictState().text;
}
/**
 * Pinta las herramientas propias de cada perfil: checklist y reportes por ubicación
 * (operador), carga y escalamiento (supervisor), conflictos, frecuencia y clima (torre),
 * indicadores y exportación (gerencia) y auditoría y usuarios (administrador).
 */
function renderRoleTools() {
  const panel = document.getElementById("roleToolsPanel");
  const body = document.getElementById("roleToolsBody");
  if (!panel || !body || !currentUser) return;

  const key = actorKey();
  const labels = {
    operador: ["Herramientas del operador aeroportuario", "Acciones rápidas para trabajo en pista, puerta y plataforma."],
    supervisor: ["Herramientas del supervisor", "Control de carga operativa, retrasos y escalamiento por turno."],
    torre: ["Herramientas de torre de control", "Soporte para radar, conflictos, clima y comunicaciones."],
    gerencia: ["Herramientas Gerencia / CORPAC", "Indicadores ejecutivos, simulación y exportación regulatoria."],
    administrador: ["Herramientas del administrador", "Vista integral de usuarios, auditoría, reportes y operación." ]
  };
  const [title, subtitle] = labels[key] || labels.operador;
  document.getElementById("roleToolsTitle").textContent = title;
  document.getElementById("roleToolsSubtitle").textContent = subtitle;

  const activeFlights = flights.filter(f => f.estado !== "Finalizado");
  const myFlights = activeFlights.slice(0, 3).map(f => `<div class="role-task"><span>${escapeHtml(f.codigo)} · ${escapeHtml(f.puerta)} · ${escapeHtml(f.ruta)}</span><button class="btn small secondary" data-open-comms="${f.id}">Coordinar</button></div>`).join("") || '<p>No hay vuelos activos asignados.</p>';
  const delayed = activeFlights.filter(f => f.estado === "Retrasado").length;
  const openIncidents = alerts.filter(a => String(a.estado || "").toLowerCase() === "abierta").length;
  const doneToday = flights.filter(f => f.estado === "Finalizado").length;

  if (key === "operador") {
    body.innerHTML = `
      <div class="role-tools-grid">
        <div class="role-tool-card">
          <h4>Checklist de turno con temporizador</h4>
          <p>Lista rápida para pista y plataforma. Cada acción queda registrada.</p>
          <div class="role-action-list">
            ${["Inspección visual de pista", "Confirmar puerta asignada", "Verificar equipo de apoyo"].map((task, i) => `<div class="role-task"><span>${task}</span><button class="btn small primary" data-role-action="op-check" data-role-value="${task}">${i === 0 ? "Iniciar" : "Completar"}</button></div>`).join("")}
          </div>
        </div>
        <div class="role-tool-card">
          <h4>Reporte por ubicación</h4>
          <p>Toca el punto operativo. El sistema autocompleta hora, usuario y severidad.</p>
          <div class="role-map">
            ${["Pista 01", "Puerta A-04", "Posición B2", "Rodaje Norte", "Plataforma", "Soporte GSE"].map(place => `<button data-role-incident="${place}">${place}</button>`).join("")}
          </div>
        </div>
        <div class="role-tool-card">
          <h4>Vista solo lo mío</h4>
          <p>Operaciones inmediatas asignadas al turno del operador.</p>
          <div class="role-mini-list">${myFlights}</div>
        </div>
      </div>`;
    return;
  }

  if (key === "supervisor") {
    body.innerHTML = `
      <div class="role-tools-grid">
        <div class="role-tool-card">
          <h4>Tablero de carga por operador</h4>
          <div class="role-kanban"><div><span>Pendiente</span><strong>${openIncidents}</strong></div><div><span>En curso</span><strong>${activeFlights.length}</strong></div><div><span>Resuelto</span><strong>${doneToday}</strong></div></div>
          <button class="btn small primary" data-role-action="sup-rebalance" data-role-value="Rebalanceo de asignaciones">Rebalancear asignaciones</button>
        </div>
        <div class="role-tool-card">
          <h4>Línea de tiempo del turno</h4>
          <div class="role-mini-list">
            <div class="timeline-item"><span>Vuelos activos</span><strong>${activeFlights.length}</strong></div>
            <div class="timeline-item"><span>Retrasos acumulados</span><strong>${delayed}</strong></div>
            <div class="timeline-item"><span>Incidencias abiertas</span><strong>${openIncidents}</strong></div>
          </div>
        </div>
        <div class="role-tool-card">
          <h4>Reglas de escalamiento</h4>
          <p>Configura aviso automático si una incidencia supera el umbral.</p>
          <label>Minutos sin atender<input id="escalationMinutes" type="number" min="5" max="90" value="20"></label>
          <button class="btn small primary" data-role-action="sup-escalation">Guardar regla</button>
        </div>
      </div>`;
    return;
  }

  if (key === "torre") {
    body.innerHTML = `
      <div class="role-tools-grid">
        <div class="role-tool-card">
          <h4>Detección de conflicto de trayectorias</h4>
          <p>${escapeHtml(conflictSummary())}</p>
          <button class="btn small primary" data-role-action="tower-conflict" data-role-value="Revision de conflicto de trayectorias">Registrar revisión</button>
        </div>
        <div class="role-tool-card">
          <h4>Bitácora de frecuencia</h4>
          <p>Mensajes torre-avión recientes y auditables.</p>
          <label>Mensaje de torre
            <textarea id="towerLogMessage" rows="3" placeholder="Ej. AVA165 autorizado a aproximación por pista 01"></textarea>
          </label>
          <button class="btn small primary" data-role-action="tower-log">Guardar en bitácora</button>
          <div class="role-mini-list">${roleToolRecentHtml("torre")}</div>
        </div>
        <div class="role-tool-card">
          <h4>Overlay meteorológico</h4>
          <div class="weather-overlay"><span>Viento 14 kt</span><span>Visibilidad 8 km</span><span>Pista sugerida 01</span></div>
          <button class="btn small primary" data-role-action="tower-weather" data-role-value="Overlay meteorologico aplicado">Aplicar recomendación</button>
        </div>
      </div>`;
    return;
  }

  if (key === "gerencia") {
    body.innerHTML = `
      <div class="role-tools-grid">
        <div class="role-tool-card">
          <h4>Comparativo histórico</h4>
          <div class="role-mini-list"><div class="timeline-item"><span>Mes actual</span><strong>${flights.length} ops</strong></div><div class="timeline-item"><span>Mes anterior</span><strong>${Math.max(0, flights.length - 4)} ops</strong></div><div class="timeline-item"><span>Tendencia</span><strong>+${Math.min(18, flights.length)}%</strong></div></div>
        </div>
        <div class="role-tool-card what-if-control">
          <h4>Simulador qué pasaría si</h4>
          <p>Proyecta impacto operativo si suben los retrasos.</p>
          <input id="whatIfDelay" type="range" min="0" max="50" value="20">
          <div class="role-export-box">Capacidad estimada: <strong id="whatIfResult">${Math.max(40, 100 - delayed * 8)}%</strong></div>
        </div>
        <div class="role-tool-card">
          <h4>Exportación regulatoria</h4>
          <p>Prepara resumen para CORPAC/DGAC con fuente automática del sistema.</p>
          <button class="btn small primary" data-role-action="corp-export" data-role-value="Exportacion regulatoria preparada">Preparar exportación</button>
        </div>
      </div>`;
    return;
  }

  body.innerHTML = `
    <div class="role-tools-grid">
      <div class="role-tool-card"><h4>Auditoría general</h4><p>${roleActions.length} acciones especiales registradas en MySQL.</p><button class="btn small primary" data-role-action="admin-audit" data-role-value="Revision integral de auditoria">Registrar revisión</button></div>
      <div class="role-tool-card"><h4>Usuarios y permisos</h4><p>${users.length || 5} usuarios principales controlados por rol y área.</p><button class="btn small secondary" data-view-jump="perfil">Ver usuarios</button></div>
      <div class="role-tool-card"><h4>Resumen operacional</h4><div class="role-mini-list"><div class="timeline-item"><span>Vuelos activos</span><strong>${activeFlights.length}</strong></div><div class="timeline-item"><span>Incidencias</span><strong>${openIncidents}</strong></div><div class="timeline-item"><span>Reportes</span><strong>${generatedReports.length}</strong></div></div></div>
    </div>`;
}

/**
 * Ejecuta la acción de una herramienta de rol y la registra en la auditoría.
 * La exportación regulatoria también crea un reporte en MySQL.
 */
async function handleRoleToolAction(action, value) {
  if (!action) return;
  let detail = value || "Accion operacional registrada";
  if (action === "sup-escalation") {
    const minutes = document.getElementById("escalationMinutes")?.value || "20";
    detail = `Regla de escalamiento configurada a ${minutes} minutos`;
  }
  if (action === "corp-export") {
    const title = "Reporte regulatorio CORPAC/DGAC";
    await fetch("/api/reportes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tipo: "Exportacion regulatoria", titulo: title, contenido: "Resumen listo para ente regulador con vuelos, incidencias, recursos y bitacora.", fecha_generacion: new Date().toISOString().slice(0, 10) })
    });
    detail = "Exportacion regulatoria preparada y reporte generado";
  }
  if (action === "tower-log") {
    const message = document.getElementById("towerLogMessage")?.value.trim();
    if (!message) return showToast("Escribe un mensaje de torre antes de guardar.");
    detail = `Bitacora de torre: ${message}`;
  }
  await logRoleAction(action.toUpperCase().replaceAll("-", "_"), detail, { vista: "dashboard", clima: action === "tower-weather" ? towerWeatherData() : undefined });
  await loadData();
  renderAll();
  showToast(detail);
}

/** Registra una incidencia de prioridad alta en la ubicación tocada en el mapa del operador. */
async function reportRoleIncident(place) {
  const response = await fetch("/api/incidencias", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tipo: "Infraestructura", prioridad: "Alta", descripcion: `Incidencia reportada desde ${place} por ${currentUser?.nombre || "operador"}.` })
  });
  if (!response.ok) return showToast("No se pudo registrar la incidencia.");
  await logRoleAction("REPORTE_UBICACION", `Incidencia geolocalizada en ${place}`, { ubicacion: place });
  await loadData();
  renderAll();
  showToast(`Incidencia registrada en ${place}.`);
}
/**
 * Carga en paralelo todos los datos de la API. Vuelos, incidencias, recursos y métricas son
 * obligatorios; reportes, solicitudes y acciones de rol son opcionales y quedan vacíos
 * si la API los niega (por ejemplo, reportes para un perfil sin permiso).
 */
async function loadData() {
  const [flightResponse, incidentResponse, resourceResponse, metricResponse, reportResponse, requestResponse, roleActionResponse] = await Promise.all([
    fetch("/api/vuelos"),
    fetch("/api/incidencias"),
    fetch("/api/recursos"),
    fetch("/api/metricas"),
    fetch("/api/reportes"),
    fetch("/api/solicitudes"),
    fetch("/api/role-tools")
  ]);
  if (![flightResponse, incidentResponse, resourceResponse, metricResponse].every(response => response.ok)) {
    throw new Error("No se pudieron cargar los datos del servidor");
  }
  flights = await flightResponse.json();
  alerts = await incidentResponse.json();
  resources = await resourceResponse.json();
  metrics = await metricResponse.json();
  generatedReports = reportResponse.ok ? await reportResponse.json() : [];
  roleActions = roleActionResponse.ok ? await roleActionResponse.json() : [];
  departureQueue = requestResponse.ok ? (await requestResponse.json()).map(item => ({
    tempId: `DEP-DB-${item.id}`,
    requestId: item.id,
    codigo: item.codigo,
    ruta: item.ruta,
    hora: item.hora,
    puerta: item.puerta,
    estado: "Programado",
    tipo: item.tipo,
    motivo: item.motivo,
    sourceArrival: item.origen_vuelo,
    dueAt: Number(item.dueAt || Date.now())
  })) : [];
}

/** Vuelve a pintar todas las vistas con los datos cargados. */
function renderAll() {
  renderFlights(document.getElementById("globalSearch").value);
  renderCapacity();
  renderProgramacion();
  renderActiveProgramacion();
  renderTraffic();
  renderResources();
  renderReports();
}

/** Entero aleatorio entre min y max, ambos incluidos. */
function randomBetween(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

/** Actualiza la fecha y la hora de Lima (GMT-5) en la cabecera. */
function updateClock() {
  const now = new Date();
  document.getElementById("dateText").textContent = now.toLocaleDateString("es-PE", { day: "2-digit", month: "short", year: "numeric" }).toUpperCase();
  document.getElementById("timeText").textContent = now.toLocaleTimeString("es-PE", { hour: "2-digit", minute: "2-digit", second: "2-digit" }) + " GMT-5";
}

// Navegación: cada botón del menú abre su vista.
document.querySelectorAll("nav button").forEach(btn => btn.addEventListener("click", () => setView(btn.dataset.view)));
document.querySelectorAll("[data-view-jump]").forEach(btn => btn.addEventListener("click", () => setView(btn.dataset.viewJump)));

/** Ejecuta la búsqueda global, abre la vista Vuelos e informa cuántos vuelos coinciden. */
function executeFlightSearch() {
  const input = document.getElementById("globalSearch");
  const term = input.value.trim().toLowerCase();
  renderFlights(input.value);
  setView("vuelos");
  const matches = flights.filter(flight => operationalStatusFor(flight) !== "Finalizado"
    && [flight.codigo, flight.ruta, flight.hora, flight.puerta, operationalStatusFor(flight), flight.tipo]
      .join(" ").toLowerCase().includes(term));
  showToast(term ? `${matches.length} vuelo${matches.length === 1 ? "" : "s"} encontrado${matches.length === 1 ? "" : "s"}.` : "Mostrando todos los vuelos activos.");
}
// Búsqueda: filtra mientras se escribe y busca al presionar Enter o el botón.
document.getElementById("globalSearch").addEventListener("input", event => renderFlights(event.target.value));
document.getElementById("globalSearch").addEventListener("keydown", event => {
  if (event.key === "Enter") executeFlightSearch();
});
document.getElementById("globalSearchButton").addEventListener("click", executeFlightSearch);
document.getElementById("refreshCapacity").addEventListener("click", () => { renderCapacity(); showToast("Capacidad de terminal actualizada."); });
document.getElementById("refreshProgram").addEventListener("click", () => { renderActiveProgramacion(); showToast("Programacion activa actualizada."); });
document.getElementById("contingencyBtn").addEventListener("click", () => showToast("Plan de contingencia: priorizar pista 01 y reasignar puerta B-02."));
document.getElementById("bell").addEventListener("click", () => showToast(alerts.map(item => `${item.codigo}: ${item.descripcion}`).join(" · ") || "No hay incidencias abiertas."));
document.getElementById("generateReport").addEventListener("click", createReport);
document.getElementById("refreshRoleTools")?.addEventListener("click", async () => { await loadData(); renderRoleTools(); showToast("Herramientas del rol actualizadas."); });
document.getElementById("refreshUsers")?.addEventListener("click", async () => {
  await loadUsers();
  showToast("Lista de usuarios actualizada.");
});

// Botón "Simular incidencia": registra una incidencia de prueba de prioridad alta.
document.getElementById("simulateIncident").addEventListener("click", async () => {
  if (!canUse("simulateIncident")) return showToast("Tu perfil no puede simular incidencias.");
  const response = await fetch("/api/incidencias", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tipo: "Infraestructura", prioridad: "Alta", descripcion: "Revisión técnica simulada en puerta C-08" })
  });
  if (!response.ok) return showToast("No se pudo registrar la incidencia.");
  await loadData();
  renderAll();
  showToast("Incidencia registrada en la base de datos.");
});

document.getElementById("towerSimulatorFrame")?.addEventListener("load", syncTowerSimulator);
// El radar se alimenta de la API cada 15 segundos.
setInterval(refreshTowerSource, 15000);

// Interruptor Enable de cada usuario.
document.addEventListener("change", event => {
  const toggle = event.target.closest("[data-toggle-user]");
  if (toggle) setUserEnabled(toggle.dataset.toggleUser, toggle.checked);
});

// Delegación de eventos: un solo listener atiende los botones de las listas generadas
// dinámicamente, identificados por sus atributos data-* (data-edit-user, data-open-comms, etc.).
document.addEventListener("click", async event => {
  const editUserBtn = event.target.closest("[data-edit-user]");
  if (editUserBtn) return editUser(editUserBtn.dataset.editUser);

  const roleActionBtn = event.target.closest("[data-role-action]");
  if (roleActionBtn) return handleRoleToolAction(roleActionBtn.dataset.roleAction, roleActionBtn.dataset.roleValue);

  const roleIncidentBtn = event.target.closest("[data-role-incident]");
  if (roleIncidentBtn) return reportRoleIncident(roleIncidentBtn.dataset.roleIncident);
  const editReportBtn = event.target.closest("[data-edit-report]");
  if (editReportBtn) return editReport(editReportBtn.dataset.editReport);

  const deleteReportBtn = event.target.closest("[data-delete-report]");
  if (deleteReportBtn) return deleteReport(deleteReportBtn.dataset.deleteReport);

  const openCommsBtn = event.target.closest("[data-open-comms]");
  if (openCommsBtn) return openFlightComms(Number(openCommsBtn.dataset.openComms));

  const closeCommsBtn = event.target.closest("[data-close-flight-comms]");
  if (closeCommsBtn || event.target.id === "flightCommsModal") return closeFlightComms();

  const sendCommsBtn = event.target.closest("[data-send-flight-comms]");
  if (sendCommsBtn) {
    const flight = flights.find(item => item.id === Number(sendCommsBtn.dataset.sendFlightComms));
    const message = document.getElementById("towerMessageSelect")?.value || "Comunicación operacional enviada.";
    closeFlightComms();
    return showToast(`${flight?.codigo || "Vuelo"}: comunicación enviada. ${message}`);
  }

  const closeFlightDetailBtn = event.target.closest("[data-close-flight-detail]");
  if (closeFlightDetailBtn || event.target.id === "flightDetailModal") return closeFlightDetail();

  const flightDetailRow = event.target.closest("[data-flight-detail]");
  if (flightDetailRow && !event.target.closest("button")) {
    return showFlightDetail(Number(flightDetailRow.dataset.flightDetail));
  }
  const jump = event.target.closest("[data-view-jump]");
  if (jump) return setView(jump.dataset.viewJump);

  const resourceMarker = event.target.closest("[data-resource-id]");
  if (resourceMarker) {
    const resource = resources.find(item => item.id === Number(resourceMarker.dataset.resourceId));
    if (resource) showToast(`${resource.codigo}: ${resource.estado} - ${resource.detalle}`);
  }

  const officialDeparture = event.target.closest("[data-official-departure]");
  if (officialDeparture) {
    if (!canUse("changeFlight")) return showToast("Tu perfil no puede confirmar salidas oficiales.");
    return markOfficialDeparture(Number(officialDeparture.dataset.officialDeparture), "Llegada generada por salida oficial");
  }

  const approveIncoming = event.target.closest("[data-approve-incoming]");
  if (approveIncoming) return approveIncomingFlight(approveIncoming.dataset.approveIncoming);

  const rejectIncoming = event.target.closest("[data-reject-incoming]");
  if (rejectIncoming) return rejectIncomingFlight(rejectIncoming.dataset.rejectIncoming);

  const saveResource = event.target.closest("[data-save-resource]");
  if (saveResource) {
    if (!canUse("updateResource")) return showToast("Tu perfil no puede actualizar recursos.");
    const resourceId = Number(saveResource.dataset.saveResource);
    const select = document.querySelector(`[data-resource-state="${resourceId}"]`);
    const response = await fetch(`/api/recursos/${resourceId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ estado: select.value })
    });
    const result = await response.json();
    if (!response.ok) return showToast(result.error || "No se pudo actualizar el recurso.");
    await loadData();
    renderAll();
    return showToast(`Recurso ${result.codigo} actualizado a ${result.estado}.`);
  }

  const id = Number(event.target.dataset.toggleStatus);
  if (!id) return;
  if (!canUse("changeFlight")) return showToast("Tu perfil no puede cambiar estados de vuelo.");
  const flight = flights.find(f => f.id === id);
  // Botón "Cambiar estado": pasa el vuelo al siguiente estado del ciclo.
  const order = ["Programado", "Embarcando", "En hora", "En vuelo", "Retrasado", "Finalizado"];
  const estado = order[(order.indexOf(flight.estado) + 1) % order.length];
  const response = await fetch(`/api/vuelos/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ estado }) });
  if (!response.ok) return showToast("No se pudo actualizar el vuelo.");
  await loadData();
  renderAll();
  showToast(`Estado de ${flight.codigo} actualizado a ${estado}.`);
});

// --- Registro de vuelos (modal) ---
const modal = document.getElementById("flightModal");

/** Hora actual en formato HH:MM. */
function currentFlightTime() {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
}

/** Genera un código de vuelo que todavía no esté registrado (máximo 100 intentos). */
function generateUniqueFlightCode() {
  const usedCodes = new Set(flights.map(flight => String(flight.codigo || "").toUpperCase()));
  let code = "";
  let attempts = 0;
  do {
    const prefix = ["AO", "CP", "LIM", "OPS", "AV"][attempts % 5];
    const number = Math.floor(1000 + Math.random() * 9000);
    code = `${prefix}${number}`;
    attempts += 1;
  } while (usedCodes.has(code) && attempts < 100);
  return code;
}

/** Sugiere la primera puerta libre; si todas están ocupadas, una al azar. */
function generateGateCode() {
  const gates = ["A-04", "B-02", "C-08", "A-09", "C-12", "B-06", "D-03", "P-01"];
  const used = new Set(flights.map(flight => String(flight.puerta || "").toUpperCase()));
  return gates.find(gate => !used.has(gate)) || gates[Math.floor(Math.random() * gates.length)];
}

/** Fecha actual en formato de Perú para el formulario de vuelo. */
function currentFlightDate() {
  return new Date().toLocaleDateString("es-PE", { day: "2-digit", month: "short", year: "numeric" });
}

/** Prellena el formulario con fecha, hora, código único y puerta libre para evitar errores de digitación. */
function prepareFlightForm() {
  document.getElementById("flightDate").value = currentFlightDate();
  document.getElementById("flightTime").value = currentFlightTime();
  document.getElementById("flightCode").value = generateUniqueFlightCode();
  document.getElementById("flightGate").value = generateGateCode();
  document.getElementById("flightStatus").value = "Programado";
}

document.getElementById("openFlightModal").addEventListener("click", () => {
  if (!canUse("createFlight")) return showToast("Tu perfil no puede registrar vuelos.");
  prepareFlightForm();
  modal.classList.add("show");
});
document.getElementById("closeFlightModal").addEventListener("click", () => modal.classList.remove("show"));
document.getElementById("swapRoute").addEventListener("click", () => {
  const origin = document.getElementById("flightOrigin");
  const destination = document.getElementById("flightDestination");
  const temp = origin.value;
  origin.value = destination.value;
  destination.value = temp;
});
modal.addEventListener("click", event => { if (event.target === modal) modal.classList.remove("show"); });

document.getElementById("clearForm").addEventListener("click", () => { document.getElementById("flightForm").reset(); prepareFlightForm(); });

// Guarda el vuelo en MySQL. El código y la puerta se envían en mayúsculas; el servidor vuelve
// a validar todos los campos y rechaza códigos duplicados (409).
document.getElementById("flightForm").addEventListener("submit", async event => {
  event.preventDefault();
  if (!canUse("createFlight")) return showToast("Tu perfil no puede registrar vuelos.");
  const response = await fetch("/api/vuelos", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      codigo: document.getElementById("flightCode").value.trim().toUpperCase(),
      ruta: `${document.getElementById("flightOrigin").value.trim()} - ${document.getElementById("flightDestination").value.trim()}`,
      hora: document.getElementById("flightTime").value.trim(),
      puerta: document.getElementById("flightGate").value.trim().toUpperCase(),
      estado: document.getElementById("flightStatus").value,
      tipo: document.getElementById("flightType").value
    })
  });
  const result = await response.json();
  if (!response.ok) return showToast(result.error || "No se pudo registrar el vuelo.");
  event.target.reset();
  modal.classList.remove("show");
  await loadData();
  renderAll();
  showToast("Vuelo guardado en la base de datos.");
});

// Pestañas Iniciar sesión / Registrarse, navegables con las flechas del teclado (WAI-ARIA tabs).
const showLoginBtn = document.getElementById("showLogin");
const showRegisterBtn = document.getElementById("showRegister");
showLoginBtn.addEventListener("click", () => showAuth("login"));
showRegisterBtn.addEventListener("click", () => showAuth("register"));

[showLoginBtn, showRegisterBtn].forEach(tab => {
  tab.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      if (document.activeElement === showLoginBtn) {
        showRegisterBtn.focus();
        showAuth("register");
      } else {
        showLoginBtn.focus();
        showAuth("login");
      }
    }
  });
});

// Inicio de sesión: la contraseña se cifra antes de enviarse (Punto 8). Si el servidor
// responde 429, se activa la cuenta regresiva del bloqueo por intentos.
document.getElementById("loginForm").addEventListener("submit", async event => {
  event.preventDefault();
  const submitButton = document.getElementById("loginSubmitButton");
  const securityMessage = document.getElementById("loginSecurityMessage");
  submitButton.disabled = true;
  submitButton.textContent = "Validando acceso...";
  let passwordEnc;
  try {
    passwordEnc = await encryptSecret(document.getElementById("loginPassword").value);
  } catch (error) {
    submitButton.disabled = false;
    submitButton.textContent = "Entrar al sistema";
    securityMessage.classList.add("error");
    securityMessage.textContent = error.message;
    return showToast(error.message);
  }
  const response = await fetch("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      dni: document.getElementById("loginDni").value.trim(),
      passwordEnc
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 429 && result.retryAfterSeconds) {
      setLoginLock(result.retryAfterSeconds);
    } else {
      submitButton.disabled = false;
      submitButton.textContent = "Entrar al sistema";
      securityMessage.classList.add("error");
      securityMessage.textContent = result.error || "No se pudo iniciar sesión.";
    }
    return showToast(result.error || "No se pudo iniciar sesión.");
  }
  submitButton.disabled = false;
  submitButton.textContent = "Entrar al sistema";
  securityMessage.classList.remove("error");
  securityMessage.textContent = "Acceso validado de forma segura.";
  await startSession(result.user);
  showToast("Sesión iniciada correctamente.");
});

// Registro: valida la política de contraseñas y la confirmación antes de cifrar y enviar.
document.getElementById("registerForm").addEventListener("submit", async event => {
  event.preventDefault();
  const password = document.getElementById("registerPassword").value;
  const confirmPassword = document.getElementById("registerPasswordConfirm").value;
  const passwordIssues = passwordPolicyIssues(password);
  if (passwordIssues.length) return showToast(`La contraseña aún requiere: ${passwordIssues.join(", ")}.`);
  if (password !== confirmPassword) return showToast("Las contraseñas no coinciden.");
  let passwordEnc;
  try {
    passwordEnc = await encryptSecret(password);
  } catch (error) {
    return showToast(error.message);
  }
  const response = await fetch("/api/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      nombre: document.getElementById("registerName").value.trim(),
      apellido: document.getElementById("registerLastName").value.trim(),
      dni: document.getElementById("registerDni").value.trim(),
      celular: document.getElementById("registerPhone").value.trim(),
      correo: document.getElementById("registerEmail").value.trim(),
      rol: document.getElementById("registerRole").value,
      area: document.getElementById("registerArea").value.trim(),
      passwordEnc
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) return showToast(result.error || "No se pudo crear el usuario.");
  event.target.reset();
  populateRegisterAreas();
  renderPasswordPolicy("registerPassword", "registerPasswordPolicy");
  showAuth("login");
  showToast("Usuario creado. Ahora inicia sesión.");
});

// Edición del perfil propio. La contraseña es opcional; si se cambia, debe cumplir la política
// y viaja cifrada. El servidor cierra las demás sesiones del usuario.
document.getElementById("profileForm").addEventListener("submit", async event => {
  event.preventDefault();
  const password = document.getElementById("profilePassword").value;
  const confirmPassword = document.getElementById("profilePasswordConfirm").value;
  if (password) {
    const passwordIssues = passwordPolicyIssues(password);
    if (passwordIssues.length) return showToast(`La nueva contraseña requiere: ${passwordIssues.join(", ")}.`);
    if (password !== confirmPassword) return showToast("La confirmación de la nueva contraseña no coincide.");
  } else if (confirmPassword) {
    return showToast("Ingresa la nueva contraseña antes de confirmarla.");
  }
  let passwordEnc = null;
  if (password) {
    try {
      passwordEnc = await encryptSecret(password);
    } catch (error) {
      return showToast(error.message);
    }
  }
  const response = await fetch("/api/auth/profile", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      nombre: document.getElementById("profileName").value.trim(),
      apellido: document.getElementById("profileLastName").value.trim(),
      celular: document.getElementById("profilePhone").value.trim(),
      correo: document.getElementById("profileEmail").value.trim(),
      area: document.getElementById("profileArea").value.trim(),
      passwordEnc
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) return showToast(result.error || "No se pudo actualizar el perfil.");
  currentUser = result.user;
  updateUserUI();
  applyPermissions();
  renderPasswordPolicy("profilePassword", "profilePasswordPolicy");
  showToast("Perfil actualizado en MySQL.");
});

// Cierre de sesión.
document.getElementById("logoutBtn").addEventListener("click", async () => {
  await fetch("/api/auth/logout", { method: "POST" });
  currentUser = null;
  showAuth("login");
  showToast("Sesión cerrada.");
});

/** Al cargar la página, recupera la sesión existente (cookie) o muestra la pantalla de acceso. */
async function checkSession() {
  try {
    const response = await fetch("/api/auth/me");
    if (!response.ok) return showAuth("login");
    const result = await response.json();
    await startSession(result.user);
  } catch (error) {
    showAuth("login");
    showToast("Inicia sesión para conectar con el servidor.");
  }
}

// Arranque: reloj de la cabecera y comprobación de sesión.
setInterval(updateClock, 1000);
updateClock();
checkSession();
