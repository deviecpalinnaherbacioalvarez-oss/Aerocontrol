# Punto 9 (alternativa sin VM): AeroControl Ops en producción on-premise sobre este equipo Windows.
# Uso:  powershell -ExecutionPolicy Bypass -File deploy\start-windows.ps1
# Requiere: Node.js, servicio MySQL80 activo y un archivo .env con la contraseña de MySQL (DB_PASSWORD).
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$envFile = Join-Path $root ".env"
if (-not (Test-Path $envFile)) {
  Copy-Item (Join-Path $root ".env.example") $envFile
  Write-Host "Se creó .env a partir de .env.example. Ábrelo, escribe tu contraseña de MySQL en DB_PASSWORD y vuelve a ejecutar este script." -ForegroundColor Yellow
  exit 1
}
$envText = Get-Content $envFile -Raw
if ($envText -match "DB_PASSWORD=tu_clave_mysql") {
  Write-Host "Falta tu contraseña de MySQL en .env (DB_PASSWORD)." -ForegroundColor Yellow
  exit 1
}

# Valores de producción (se pueden cambiar en .env)
$prod = @{ HOST = "0.0.0.0"; PORT = "8443"; REQUIRE_ENCRYPTED_CREDENTIALS = "1"; HEADERS_TIMEOUT_MS = "10000"; REQUEST_TIMEOUT_MS = "15000" }
foreach ($key in $prod.Keys) {
  if ($envText -match "(?m)^$key=") { $envText = [regex]::Replace($envText, "(?m)^$key=.*$", "$key=$($prod[$key])") }
  else { $envText = $envText.TrimEnd() + "`r`n$key=$($prod[$key])`r`n" }
}
[IO.File]::WriteAllText($envFile, $envText)

if (-not (Test-Path (Join-Path $root "node_modules\mysql2"))) { npm install --omit=dev --no-audit --no-fund }
if (-not (Test-Path (Join-Path $root "certs\server.crt"))) { node scripts/generate-cert.mjs }

$mysql = Get-Service -Name "MySQL80" -ErrorAction SilentlyContinue
if ($mysql -and $mysql.Status -ne "Running") { Write-Host "El servicio MySQL80 está detenido. Inícialo y vuelve a intentar." -ForegroundColor Yellow; exit 1 }

$ips = (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" }).IPAddress
Write-Host "AeroControl Ops (producción on-premise) en:" -ForegroundColor Green
Write-Host "  https://localhost:8443"
foreach ($ip in $ips) { Write-Host "  https://${ip}:8443" }
Write-Host "Si Windows pregunta por el Firewall, permite el acceso en redes privadas para que otros equipos de la red puedan entrar."
node --env-file=.env server-mysql.mjs
