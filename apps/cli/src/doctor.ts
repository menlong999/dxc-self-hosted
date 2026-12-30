import { constants } from "node:fs";
import { access, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { doctorResultSchema, type DoctorCheck, type DoctorResult } from "@dxc/contracts";

import { findSkillInstallerResidue, inspectSkillInstallation } from "./skills.js";

export interface DoctorRuntime {
  readonly currentDirectory: string;
  readonly nodeVersion: string;
  readonly skillDirectory?: string;
  readonly sqliteFts5Available?: boolean;
  readonly runtimeOnly?: boolean;
  readonly stateDirectory?: string;
}

async function stateDirectoryCheck(directory: string): Promise<DoctorCheck> {
  let probe: string | undefined;
  let valid: boolean;
  try {
    probe = await mkdtemp(path.join(directory, ".dxc-doctor-"));
    await writeFile(path.join(probe, "pending"), "probe", { mode: 0o600, flag: "wx" });
    await writeFile(path.join(probe, "saved"), "previous", { mode: 0o600, flag: "wx" });
    await rename(path.join(probe, "pending"), path.join(probe, "saved"));
    valid = (await readFile(path.join(probe, "saved"), "utf8")) === "probe";
  } catch {
    valid = false;
  } finally {
    if (probe !== undefined) {
      try {
        await rm(probe, { recursive: true, force: true });
      } catch {
        valid = false;
      }
    }
  }
  return {
    name: "state-directory",
    status: valid ? "ok" : "error",
    message: valid
      ? "Selected state directory write and atomic rename passed in this execution environment"
      : "Selected state directory write, atomic rename, or probe cleanup failed; grant access through the host before continuing",
  };
}

function detectSqliteFts5(): boolean {
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(":memory:");
    database.exec("CREATE VIRTUAL TABLE dxc_doctor_fts USING fts5(body, tokenize = 'trigram')");
    return true;
  } catch {
    return false;
  } finally {
    database?.close();
  }
}

function nodeRuntimeCheck(nodeVersion: string, sqliteFts5Available: boolean): DoctorCheck {
  const [majorPart, minorPart] = nodeVersion.replace(/^v/u, "").split(".");
  const majorVersion = Number.parseInt(majorPart ?? "", 10);
  const minorVersion = Number.parseInt(minorPart ?? "", 10);
  const versionSupported = (majorVersion === 22 && minorVersion >= 16) || majorVersion >= 24;
  const supported = versionSupported && sqliteFts5Available;

  return {
    name: "node-runtime",
    status: supported ? "ok" : "error",
    message: !versionSupported
      ? "Node.js 22.16+ or 24+ is required"
      : supported
        ? "Node.js 22.16+ or 24+ runtime with SQLite FTS5 detected"
        : "Node.js SQLite FTS5 with trigram support is required",
  };
}

async function workingDirectoryCheck(currentDirectory: string): Promise<DoctorCheck> {
  try {
    await access(currentDirectory, constants.R_OK | constants.W_OK);
    return {
      name: "working-directory",
      status: "ok",
      message:
        "Working directory access check passed; this does not verify project state directories or host sandbox write permission",
    };
  } catch {
    return {
      name: "working-directory",
      status: "error",
      message: "Working directory is not readable and writable",
    };
  }
}

async function officialSkillsCheck(skillDirectory: string): Promise<DoctorCheck> {
  const valid = await inspectSkillInstallation(skillDirectory);
  return {
    name: "official-skills",
    status: valid ? "ok" : "error",
    message: valid
      ? "Official DxC Skills match this CLI"
      : "Official DxC Skills are missing, modified, conflicting, or from another CLI version",
  };
}

async function skillInstallerResidueCheck(skillDirectory: string): Promise<DoctorCheck> {
  const residue = await findSkillInstallerResidue(skillDirectory);
  return {
    name: "skill-install-residue",
    status: residue.length === 0 ? "ok" : "error",
    message:
      residue.length === 0
        ? "No stale DxC installer directories are visible to the host Skill scanner"
        : "Stale DxC installer directories are visible to the host Skill scanner; move them outside the Skill directory and reload the host",
  };
}

export async function runDoctor(runtime: DoctorRuntime): Promise<DoctorResult> {
  const checks = [
    nodeRuntimeCheck(runtime.nodeVersion, runtime.sqliteFts5Available ?? detectSqliteFts5()),
    await workingDirectoryCheck(runtime.currentDirectory),
    ...(runtime.skillDirectory === undefined
      ? runtime.runtimeOnly === true
        ? []
        : [
            {
              name: "official-skills" as const,
              status: "error" as const,
              message:
                "Select --target or --directory to verify the host Skills; --runtime-only checks no host installation",
            },
          ]
      : [
          await officialSkillsCheck(runtime.skillDirectory),
          await skillInstallerResidueCheck(runtime.skillDirectory),
        ]),
    ...(runtime.stateDirectory === undefined
      ? []
      : [await stateDirectoryCheck(runtime.stateDirectory)]),
  ];
  const ok = checks.every((check) => check.status === "ok");

  return doctorResultSchema.parse({
    ok,
    command: "doctor",
    data: {
      status: ok ? "ok" : "error",
      scope:
        runtime.runtimeOnly === true && runtime.skillDirectory === undefined
          ? "runtime-only"
          : "local-installation",
      hostCapabilities: "not-checked",
      checks,
    },
  });
}
