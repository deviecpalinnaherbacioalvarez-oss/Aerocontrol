# AeroControl Ops: puntos 7, 8 y 9 (seguridad y despliegue on-premise)

Esta guía explica qué se implementó en el código para los puntos 7 y 8, cómo desplegar la aplicación en un servidor propio (punto 9) y cómo sacar las evidencias para el Informe Final (sección 9.3) y la presentación (lámina 11).

## Qué se implementó

| Punto | Qué pide el examen | Implementación | Archivo |
|---|---|---|---|
| 7 | Sin alertas rojas ni naranjas en el escaneo manual con OWASP ZAP | `Content-Security-Policy` estricta (sin `unsafe-inline` ni `unsafe-eval`), `X-Frame-Options: SAMEORIGIN`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`, HSTS bajo HTTPS y `Cache-Control: no-store` en HTML | `lib/transport-security.mjs`, `server-mysql.mjs` |
| 7 | (alerta "Absence of Anti-CSRF Tokens") | Token CSRF *double-submit*: cookie `aerocontrol_csrf` (`SameSite=Strict`), cabecera `X-CSRF-Token` en cada petición que modifica datos y campo oculto `csrf_token` en los formularios. Se bloquean peticiones de otro origen (`Origin` / `Sec-Fetch-Site`) | `lib/transport-security.mjs`, `public/js/app.js` |
| 7 | CSP sin `unsafe-inline` | El CSS y el JS que estaban dentro de `index.html` pasaron a `public/css/app.css` y `public/js/app.js`. Los estilos dinámicos se aplican por CSSOM (`data-dyn-style`) | `public/` |
| 8 | Capa de transporte segura | HTTPS con TLS 1.2 o superior (`npm run cert` genera el certificado), redirección opcional HTTP → HTTPS y cookie de sesión con `Secure` + `HttpOnly` | `server-mysql.mjs`, `scripts/generate-cert.mjs` |
| 8 | Cifrado desde el front-end | El navegador cifra la contraseña con RSA-OAEP (SHA-256, Web Crypto API) usando la clave pública del servidor y un *nonce* de un solo uso (`GET /api/auth/crypto-challenge`). Un sobre reenviado (replay), manipulado o vencido no da acceso. El front-end se niega a enviar credenciales si la página no está en HTTPS | `public/js/app.js`, `lib/transport-security.mjs` |
| 8 | Límite de intentos | Ya existía del punto 6: 5 intentos fallidos producen un bloqueo de 15 minutos (`429` + `Retry-After`). Con `REQUIRE_ENCRYPTED_CREDENTIALS=1`, todo envío en texto plano o con un sobre inválido cuenta como intento fallido | `server-mysql.mjs` |
| Extra | Mitigación de SlowHTTPTest | `headersTimeout` de 10 s y `requestTimeout` de 15 s en el servidor Node | `server-mysql.mjs` |

Pruebas automáticas: `npm test` ejecuta 16 pruebas, entre ellas 7 nuevas en `tests/transport-security.test.mjs` (cabeceras, CSP, CSRF, cifrado RSA-OAEP, anti-replay, secuencia 401 ×4 → 429 y cookie `Secure` + HSTS sobre HTTPS).

## Probar en tu PC (Windows)

```powershell
npm install
npm run cert          # crea certs/server.crt y certs/server.key
npm test              # 16/16
```

Crea un archivo `.env` a partir de `.env.example` con tu contraseña de MySQL y ejecuta `npm run start:mysql`. Luego abre `https://localhost:4173`. El navegador avisará de que el certificado es autofirmado: acepta el aviso o importa `certs/server.crt` en *Entidades de certificación raíz de confianza* para ver el candado limpio.

## Punto 9 (opción usada): servidor on-premise en el propio equipo Windows

Si la VM es demasiado lenta, el mismo equipo Windows hace de servidor de producción en la red local, con MySQL80 y HTTPS:

1. Copia `.env.example` como `.env` y escribe tu contraseña de MySQL en `DB_PASSWORD`.
2. Ejecuta `powershell -ExecutionPolicy Bypass -File deploy\start-windows.ps1`.
3. El script fija `HOST=0.0.0.0`, `PORT=8443` y `REQUIRE_ENCRYPTED_CREDENTIALS=1`, genera el certificado si falta y muestra las URL (`https://<IP-del-equipo>:8443`). Permite el acceso en el aviso del Firewall de Windows (red privada).
4. Evidencias: la URL abierta desde otro equipo o celular de la misma red, y la consola del servidor en ejecución.

## Punto 9 (alternativa): servidor propio en una VM Ubuntu

### 1. Crear la VM (VirtualBox)
1. Descarga **Ubuntu Server 24.04 LTS** y crea una VM con 2 CPU, 2–4 GB de RAM y 20 GB de disco.
2. Red: elige **Adaptador puente** para que otros equipos de la red (el profesor, tus compañeros) puedan entrar. Para una demo solo en tu laptop sirve **Adaptador solo-anfitrión**, que usa la red `192.168.56.x`.
3. Instala Ubuntu con la opción **OpenSSH server**.

### 2. Desplegar (dentro de la VM)
```bash
sudo apt-get install -y git
git clone https://github.com/deviecpalinnaherbacioalvarez-oss/Aerocontrol.git
cd Aerocontrol
sudo bash deploy/setup-ubuntu.sh
```
El script instala Node.js 24 y MySQL 8, crea la base `aerocontrol_ops` con un usuario propio (no usa root), genera el certificado para la IP de la VM, configura `.env` con `REQUIRE_ENCRYPTED_CREDENTIALS=1`, deja la app como servicio `systemd` (se reinicia sola) y abre en el firewall solo los puertos 22, 80 y 443. Al final muestra la URL: `https://<IP-de-la-VM>`.

Comandos útiles: `sudo systemctl status aerocontrol`, `sudo journalctl -u aerocontrol -f`. Para actualizar después de un `git pull`, vuelve a ejecutar `sudo bash deploy/setup-ubuntu.sh`.

### 3. Evidencias del punto 9
- Captura de `https://<IP>` abierto desde Windows (otro equipo), mostrando el candado o los datos del certificado.
- Captura de `sudo systemctl status aerocontrol` en estado *active (running)*.
- Inicio de sesión funcionando en la URL de producción.

## Punto 7: escaneo manual con OWASP ZAP (desde Windows)
1. Instala **ZAP** (zaproxy.org) y elige **Manual Explore** con URL `https://<IP-de-la-VM>`. Abre el navegador que lanza ZAP.
2. Navega por toda la app: login, panel, vuelos, incidencias, recursos, reportes, perfil y radar. Así ZAP registra todas las rutas.
3. Revisa la pestaña **Alerts**: no deben aparecer alertas rojas (High) ni naranjas (Medium). Si queda alguna, anota su nombre y URL y la revisamos.
4. Evidencia: captura del árbol de *Alerts* y el reporte en *Report → Generate Report* (HTML).

### Fuzzer sobre el login (límite de intentos)
1. En *History*, clic derecho sobre `POST /api/auth/login` → **Attack → Fuzz…**
2. Cambia el cuerpo a `{"dni":"34567890","password":"x"}`, selecciona la `x` y agrega como *payload* una lista de 10–15 contraseñas.
3. Ejecuta. Resultado esperado: los primeros 4 intentos responden **401** y desde el 5.º **429** (bloqueo de 15 min con `Retry-After`). En producción el texto plano además se rechaza porque el servidor exige la contraseña cifrada.
4. Evidencia: captura de la tabla de resultados del Fuzzer.

## Punto 8: evidencias de HTTPS y cifrado
- Candado o datos del certificado en el navegador (TLS 1.2/1.3).
- En DevTools → Network → `login` → *Payload*: el cuerpo lleva `passwordEnc` (`keyId`, `nonce`, `data` en Base64). La contraseña no aparece en texto plano.
- Pestaña *Cookies*: `aerocontrol_session` con `HttpOnly`, `Secure` y `SameSite=Lax`.
- Cabeceras de respuesta: `Strict-Transport-Security` y `Content-Security-Policy`.

## SlowHTTPTest (opcional, desde Kali o Ubuntu)
```bash
slowhttptest -c 500 -H -i 10 -r 200 -t GET -u https://<IP-de-la-VM>/ -x 24 -p 3 -g -o slow_produccion
```
Compara el resultado con la prueba anterior (caída a los ~5 s) para mostrar el efecto de `headersTimeout` y `requestTimeout`.
