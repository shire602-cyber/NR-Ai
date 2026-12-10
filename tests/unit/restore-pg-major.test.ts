import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = process.cwd();
const TIMEOUT_MS = 60_000;

interface StubOptions {
  pgDumpVersion?: string;
  pgRestoreVersion?: string;
}

function shQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

function writeStub(stubDir: string, name: string, logFile: string, body: string): void {
  const filePath = path.join(stubDir, name);
  const content = [
    "#!/bin/sh",
    'LOG_TARGET="${STUB_LOG:-}"',
    `[ -n "$LOG_TARGET" ] || LOG_TARGET=${shQuote(logFile)}`,
    `printf '%s %s\\n' "$0" "$*" >> "$LOG_TARGET"`,
    body,
    "",
  ].join("\n");
  writeFileSync(filePath, content, { encoding: "utf8", mode: 0o755 });
  chmodSync(filePath, 0o755);
}

function createStubEnv(
  tempDir: string,
  options: StubOptions = {}
): { stubDir: string; logFile: string } {
  const stubDir = path.join(tempDir, "bin");
  const logFile = path.join(tempDir, "stub.log");
  mkdirSync(stubDir, { recursive: true });

  const pgDumpVersion = options.pgDumpVersion ?? "17.2";
  const pgRestoreVersion = options.pgRestoreVersion ?? "17.2";

  writeStub(stubDir, "sha256sum", logFile, "exit 0");
  writeStub(
    stubDir,
    "psql",
    logFile,
    [
      'case "$*" in',
      "  *server_version_num*) printf '170002\\n' ;;",
      "  *) printf '0\\n' ;;",
      "esac",
      "exit 0",
    ].join("\n")
  );
  writeStub(
    stubDir,
    "pg_dump",
    logFile,
    [
      'if [ "${1:-}" = "--version" ]; then',
      `  printf 'pg_dump (PostgreSQL) %s\\n' ${shQuote(pgDumpVersion)}`,
      "fi",
      "exit 0",
    ].join("\n")
  );
  writeStub(
    stubDir,
    "pg_restore",
    logFile,
    [
      'if [ "${1:-}" = "--version" ]; then',
      `  printf 'pg_restore (PostgreSQL) %s\\n' ${shQuote(pgRestoreVersion)}`,
      "fi",
      "exit 0",
    ].join("\n")
  );
  writeStub(stubDir, "age", logFile, "exit 0");
  writeStub(
    stubDir,
    "docker",
    logFile,
    [
      "while [ $# -gt 0 ]; do",
      '  case "$1" in',
      "    --context) [ $# -ge 2 ] || exit 0; shift 2 ;;",
      "    run) exit 3 ;;",
      "    *) exit 0 ;;",
      "  esac",
      "done",
      "exit 0",
    ].join("\n")
  );

  return { stubDir, logFile };
}

function buildEnv(
  stubDir: string,
  logFile: string,
  overrides: Record<string, string | undefined> = {}
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PG_BIN;
  delete env.PG_CLIENT_MAJOR;
  delete env.SOURCE_DATABASE_URL;
  delete env.SCRATCH_DATABASE_URL;
  delete env.AGE_IDENTITY;
  delete env.BACKUP_CONF;
  env.PATH = `${stubDir}${path.delimiter}${process.env.PATH ?? ""}`;
  env.STUB_LOG = logFile;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

function withTempDir(fn: (tempDir: string) => void): void {
  const tempDir = mkdtempSync(path.join(tmpdir(), "restore-pg-major-"));
  try {
    fn(tempDir);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === "win32")("restore tools PG_CLIENT_MAJOR", () => {
  it("railway-restore-drill.sh rejects non-numeric PG_CLIENT_MAJOR before calling any stub", () => {
    withTempDir((tempDir) => {
      const { stubDir, logFile } = createStubEnv(tempDir);
      const result = spawnSync(
        "bash",
        [path.join(repoRoot, "scripts/ops/railway-restore-drill.sh")],
        {
          cwd: repoRoot,
          encoding: "utf8",
          timeout: TIMEOUT_MS,
          env: buildEnv(stubDir, logFile, {
            SOURCE_DATABASE_URL: "postgres://unused:unused@source.invalid:5432/source_db",
            SCRATCH_DATABASE_URL: "postgres://unused:unused@scratch.invalid:5432/scratch_db",
            PG_CLIENT_MAJOR: "17a",
          }),
        }
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("PG_CLIENT_MAJOR");
      const logContent = existsSync(logFile) ? readFileSync(logFile, "utf8").trim() : "";
      expect(logContent).toBe("");
    });
  });

  it("railway-restore-drill.sh rejects pg_restore older than pg_dump or scratch server", () => {
    withTempDir((tempDir) => {
      const { stubDir, logFile } = createStubEnv(tempDir, {
        pgDumpVersion: "17.2",
        pgRestoreVersion: "16.4",
      });
      const result = spawnSync(
        "bash",
        [path.join(repoRoot, "scripts/ops/railway-restore-drill.sh")],
        {
          cwd: repoRoot,
          encoding: "utf8",
          timeout: TIMEOUT_MS,
          env: buildEnv(stubDir, logFile, {
            SOURCE_DATABASE_URL: "postgres://unused:unused@source.invalid:5432/source_db",
            SCRATCH_DATABASE_URL: "postgres://unused:unused@scratch.invalid:5432/scratch_db",
            PG_BIN: stubDir,
          }),
        }
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("pg_restore is version 16");
    });
  });

  it("railway-restore-drill.sh passes version checks with pg_dump 17 and pg_restore 17", () => {
    withTempDir((tempDir) => {
      const { stubDir, logFile } = createStubEnv(tempDir, {
        pgDumpVersion: "17.2",
        pgRestoreVersion: "17.2",
      });
      const result = spawnSync(
        "bash",
        [path.join(repoRoot, "scripts/ops/railway-restore-drill.sh")],
        {
          cwd: repoRoot,
          encoding: "utf8",
          timeout: TIMEOUT_MS,
          env: buildEnv(stubDir, logFile, {
            SOURCE_DATABASE_URL: "postgres://unused:unused@source.invalid:5432/source_db",
            SCRATCH_DATABASE_URL: "postgres://unused:unused@scratch.invalid:5432/scratch_db",
            PG_BIN: stubDir,
          }),
        }
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("dump is empty");
    });
  });

  it("restore-drill.sh defaults to postgres:17-bookworm when PG_CLIENT_MAJOR is unset", () => {
    withTempDir((tempDir) => {
      const { stubDir, logFile } = createStubEnv(tempDir);
      const dumpFile = path.join(tempDir, "db.dump.age");
      writeFileSync(dumpFile, "stub-dump", "utf8");

      const result = spawnSync(
        "bash",
        [path.join(repoRoot, "scripts/ops/restore-drill.sh"), dumpFile],
        {
          cwd: repoRoot,
          encoding: "utf8",
          timeout: TIMEOUT_MS,
          env: buildEnv(stubDir, logFile, {
            AGE_IDENTITY: path.join(tempDir, "backup.key"),
            BACKUP_CONF: "/nonexistent",
          }),
        }
      );

      expect(result.error).toBeUndefined();
      expect(existsSync(logFile)).toBe(true);
      expect(readFileSync(logFile, "utf8")).toContain("postgres:17-bookworm");
    });
  });

  it("restore-drill.sh uses postgres:16-bookworm when PG_CLIENT_MAJOR=16", () => {
    withTempDir((tempDir) => {
      const { stubDir, logFile } = createStubEnv(tempDir);
      const dumpFile = path.join(tempDir, "db.dump.age");
      writeFileSync(dumpFile, "stub-dump", "utf8");

      const result = spawnSync(
        "bash",
        [path.join(repoRoot, "scripts/ops/restore-drill.sh"), dumpFile],
        {
          cwd: repoRoot,
          encoding: "utf8",
          timeout: TIMEOUT_MS,
          env: buildEnv(stubDir, logFile, {
            AGE_IDENTITY: path.join(tempDir, "backup.key"),
            BACKUP_CONF: "/nonexistent",
            PG_CLIENT_MAJOR: "16",
          }),
        }
      );

      expect(result.error).toBeUndefined();
      expect(existsSync(logFile)).toBe(true);
      expect(readFileSync(logFile, "utf8")).toContain("postgres:16-bookworm");
    });
  });

  it("restore-drill.sh rejects non-numeric PG_CLIENT_MAJOR before calling docker", () => {
    withTempDir((tempDir) => {
      const { stubDir, logFile } = createStubEnv(tempDir);
      const dumpFile = path.join(tempDir, "db.dump.age");
      writeFileSync(dumpFile, "stub-dump", "utf8");

      const result = spawnSync(
        "bash",
        [path.join(repoRoot, "scripts/ops/restore-drill.sh"), dumpFile],
        {
          cwd: repoRoot,
          encoding: "utf8",
          timeout: TIMEOUT_MS,
          env: buildEnv(stubDir, logFile, {
            AGE_IDENTITY: path.join(tempDir, "backup.key"),
            BACKUP_CONF: "/nonexistent",
            PG_CLIENT_MAJOR: "x",
          }),
        }
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("PG_CLIENT_MAJOR");
      expect(existsSync(logFile)).toBe(false);
    });
  });

  it("scripts/rehearsal/run.mjs rejects non-numeric PG_CLIENT_MAJOR before calling docker", () => {
    withTempDir((tempDir) => {
      const { stubDir, logFile } = createStubEnv(tempDir);
      const result = spawnSync(
        process.execPath,
        [path.join(repoRoot, "scripts/rehearsal/run.mjs")],
        {
          cwd: repoRoot,
          encoding: "utf8",
          timeout: TIMEOUT_MS,
          env: buildEnv(stubDir, logFile, {
            PG_CLIENT_MAJOR: "17a",
          }),
        }
      );

      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("PG_CLIENT_MAJOR");
      expect(existsSync(logFile)).toBe(false);
    });
  });

  it("scripts/rehearsal/run.mjs defaults to postgres:17-bookworm when unset", () => {
    withTempDir((tempDir) => {
      const { stubDir, logFile } = createStubEnv(tempDir);
      const result = spawnSync(
        process.execPath,
        [path.join(repoRoot, "scripts/rehearsal/run.mjs")],
        {
          cwd: repoRoot,
          encoding: "utf8",
          timeout: TIMEOUT_MS,
          env: buildEnv(stubDir, logFile),
        }
      );

      expect(result.error).toBeUndefined();
      expect(existsSync(logFile)).toBe(true);
      expect(readFileSync(logFile, "utf8")).toContain("postgres:17-bookworm");
    });
  });
});
