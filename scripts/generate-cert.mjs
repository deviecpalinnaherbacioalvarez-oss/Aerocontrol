// Punto 8: genera un certificado TLS autofirmado para HTTPS (desarrollo y servidor on-premise).
// Uso: npm run cert -- 192.168.1.50 aerocontrol.local   (IPs o nombres extra del servidor)
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import selfsigned from "selfsigned";

const root = fileURLToPath(new URL("..", import.meta.url));
const outDir = join(root, "certs");
const force = process.argv.includes("--force");
const extras = process.argv.slice(2).filter(arg => arg !== "--force");

if (!force && existsSync(join(outDir, "server.crt")) && existsSync(join(outDir, "server.key"))) {
  console.log("Ya existe certs/server.crt. Usa --force para regenerarlo.");
  process.exit(0);
}

const isIp = value => /^\d{1,3}(\.\d{1,3}){3}$/.test(value) || value.includes(":");
const localIps = Object.values(networkInterfaces()).flat().filter(nic => nic && nic.family === "IPv4").map(nic => nic.address);
const names = [...new Set(["localhost", "127.0.0.1", ...localIps, ...extras])];
const altNames = names.map(value => (isIp(value) ? { type: 7, ip: value } : { type: 2, value }));

const pems = selfsigned.generate(
  [{ name: "commonName", value: extras.find(value => !isIp(value)) || "AeroControl Ops" }, { name: "organizationName", value: "AeroControl Ops" }],
  {
    days: 365,
    keySize: 2048,
    algorithm: "sha256",
    extensions: [
      { name: "basicConstraints", cA: false },
      { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
      { name: "extKeyUsage", serverAuth: true },
      { name: "subjectAltName", altNames }
    ]
  }
);

mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "server.key"), pems.private, { mode: 0o600 });
writeFileSync(join(outDir, "server.crt"), pems.cert);
console.log(`Certificado generado en ${outDir} para: ${names.join(", ")}`);
console.log("Válido por 365 días. El navegador lo marcará como autofirmado hasta que lo importes como confiable.");
