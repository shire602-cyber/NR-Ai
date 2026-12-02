import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = process.cwd();
const clientRoot = join(root, "client", "src");
const viteConfig = readFileSync(join(root, "vite.config.ts"), "utf8");
const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
const railwaySettingsPath = "deploy/railway-service-settings.json";
const railwaySettings = JSON.parse(readFileSync(join(root, railwaySettingsPath), "utf8"));
const failures = [];

const limitMatch = viteConfig.match(/chunkSizeWarningLimit:\s*(\d+)/);
if (!limitMatch) {
  failures.push("vite.config.ts must set chunkSizeWarningLimit explicitly.");
} else if (Number(limitMatch[1]) > 500) {
  failures.push(`chunkSizeWarningLimit is ${limitMatch[1]}; keep it at or below 500 KB.`);
}

if (/npm ci[^\n]*\|\|\s*npm install/.test(dockerfile)) {
  failures.push(
    "Dockerfile must fail fast on npm ci; remove npm install fallbacks so lockfile drift breaks the build."
  );
}

// Railway Config as Code is retired (read until 2027-01-01 only). Settings live in the
// dashboard; the checked-in record must stay accurate and no root config file may return.
for (const name of ["railway.json", "railway.toml"]) {
  if (existsSync(join(root, name))) {
    failures.push(
      `${name} must not exist at the repo root; Railway settings live in the dashboard (record: ${railwaySettingsPath}).`
    );
  }
}

if (railwaySettings?.shared?.healthcheckPath !== "/health/ready") {
  failures.push(
    `${railwaySettingsPath} must record the health check as /health/ready so a deploy whose database or Redis throttle store is down never takes traffic (T-233).`
  );
}

if (railwaySettings?.shared?.preDeployCommand !== "node dist/migrate.js") {
  failures.push(
    `${railwaySettingsPath} must record the pre-deploy command as "node dist/migrate.js" (migrations run in the release phase).`
  );
}

if (railwaySettings?.environments?.production?.sleepApplication !== false) {
  failures.push(
    `${railwaySettingsPath} must record production sleepApplication as false (production never sleeps).`
  );
}

if (railwaySettings?.environments?.staging?.sleepApplication !== true) {
  failures.push(
    `${railwaySettingsPath} must record staging sleepApplication as true (Serverless enabled in staging).`
  );
}

for (const file of walk(clientRoot)) {
  if (!/\.(ts|tsx|js|jsx)$/.test(file)) continue;
  const source = readFileSync(file, "utf8");
  if (/from ['"]exceljs['"]|import\(['"]exceljs['"]\)/.test(source)) {
    failures.push(
      `${relative(root, file)} imports exceljs in browser code. Use server-side XLSX routes instead.`
    );
  }
  if (/from ['"]pdfjs-dist['"]/.test(source)) {
    failures.push(
      `${relative(root, file)} statically imports pdfjs-dist. Use the lazy PDF loader so route chunks stay light.`
    );
  }
}

if (failures.length > 0) {
  console.error("Client bundle hygiene check failed:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log("Client bundle hygiene check passed.");

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      yield* walk(path);
    } else {
      yield path;
    }
  }
}
