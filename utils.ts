import { spawn } from "child_process";
import readline from "node:readline/promises";
import { readFile, appendFile } from "fs/promises";
import { stdin as input, stdout as output } from "node:process";
import { parseAllDocuments } from "yaml";
import { existsSync, writeFileSync } from "fs";
import * as path from "path";
import {
  USER,
  JUMP_HOST,
  TARGET_HOST,
  GIT_BRANCH,
  LOCAL_GITHUB_REPOSITORY,
  REMOTE_GITHUB_REPOSITORY,
  KUBECONFIG,
  BACKUP_MOUNT_POINT,
  ROLLOUT_WAIT_SECONDS,
  MOVES
} from "./constants.js";

export type CommandResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

export type NfsEndpoint = {
  server: string;
  path: string;
};

export type Move = {
  from: NfsEndpoint;
  to: NfsEndpoint;
};

export type VolumeStatus = "migrate" | "done" | "unmatched" | "missing" | "not-configured";

export type VolumePlan = {
  status: VolumeStatus;
  volumeName?: string;
  server?: string;
  path?: string;
  nextServer?: string;
  nextPath?: string;
  move?: Move;
  reason?: string;
};

export type DatabaseIdentity = {
  line: string;
  dc: string;
  type: string;
  podName: string;
  fullName: string;
  branch: string;
};

export type DatabasePlan = DatabaseIdentity & {
  databaseName: string;
  shortName: string;
  namespace: string;
  statefulSetName: string;
  statefulSetFile: string;
  cronJobFile: string;
  wal: VolumePlan;
  extra: VolumePlan;
  cronJobVolumeName: string | null;
  walLeaf: string | null;
};

export type PodRef = {
  namespace: string;
  name: string;
  ready: string;
  state: string;
};

export type LiveMount = {
  server: string;
  path: string;
};

export type LiveMounts = {
  wal: LiveMount | null;
  extra: LiveMount | null;
};

type ListedDatabase = {
  fullName: string;
  shortName: string;
};

const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;
const SAFE_DATABASE = /^[A-Za-z0-9_]+$/;

export function redColor(text: string) {
  return `\x1b[31m${text}\x1b[0m`;
}

export function greenColor(text: string) {
  return `\x1b[32m${text}\x1b[0m`;
}

export function fileExists(filePath: string): boolean {
  return existsSync(filePath);
}

export function kubeconfigArg(): string {
  const value = typeof KUBECONFIG === "string" ? KUBECONFIG.trim() : "";
  return value ? `--kubeconfig "${value}"` : "";
}

export async function confirmWithY(message = "Continue? [y/N]: "): Promise<boolean> {
  const rl = readline.createInterface({ input, output });
  const answer = await rl.question(message);
  rl.close();
  return answer.trim().toLowerCase() === "y";
}

export async function appendLineToFile(filePath: string, line: string): Promise<void> {
  await appendFile(filePath, `${line}\n`, "utf-8");
}

export async function readLinesFromFile(filePath: string): Promise<string[]> {
  const content = await readFile(filePath, "utf8");
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((line) => !line.startsWith("#"));
}

export async function readFileAsString(filePath: string): Promise<string> {
  return await readFile(filePath, "utf8");
}

export function runLocalBash(bashScript: string): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", ["-s"], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (data: Buffer) => {
      stdout += data.toString();
    });
    child.stderr.on("data", (data: Buffer) => {
      stderr += data.toString();
    });
    child.on("error", (error) => reject(error));
    child.on("close", (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });

    child.stdin.write(bashScript);
    child.stdin.end();
  });
}

export function runBashOverDoubleSsh(
  jumpHost: string,
  targetHost: string,
  bashScript: string
): Promise<CommandResult> {
  const maxRetries = 5;
  const retryDelayMs = 3000;

  const execute = (retryCount: number): Promise<CommandResult> => {
    return new Promise((resolve, reject) => {
      const child = spawn("ssh", ["-A", jumpHost, "ssh", targetHost, "bash -s"], {
        stdio: ["pipe", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";

      child.stdout.on("data", (data: Buffer) => {
        stdout += data.toString();
      });
      child.stderr.on("data", (data: Buffer) => {
        stderr += data.toString();
      });
      child.on("error", (error) => reject(error));
      child.on("close", (code) => {
        const normalizedStderr = stderr.replace(/\r\n/g, "\n").trim();
        const retryableError =
          /^kex_exchange_identification: read: Connection reset by peer\nConnection reset by \S+ port 2222$/;
        const shouldRetry = retryableError.test(normalizedStderr) && retryCount < maxRetries;

        if (shouldRetry) {
          console.warn(
            `SSH connection reset by the server. Retry ${retryCount + 1} of ${maxRetries} in ${retryDelayMs} ms.`
          );
          setTimeout(() => {
            execute(retryCount + 1).then(resolve).catch(reject);
          }, retryDelayMs);
          return;
        }

        resolve({ exitCode: code ?? 1, stdout, stderr });
      });

      child.stdin.write(bashScript);
      child.stdin.end();
    });
  };

  return execute(0);
}

export function requireRepositoryPaths(): boolean {
  const local = typeof LOCAL_GITHUB_REPOSITORY === "string" ? LOCAL_GITHUB_REPOSITORY.trim() : "";
  const remote = typeof REMOTE_GITHUB_REPOSITORY === "string" ? REMOTE_GITHUB_REPOSITORY.trim() : "";
  const localMissing = local.length === 0;
  const remoteMissing = remote.length === 0;
  if (!localMissing && !remoteMissing) {
    if (!fileExists(local)) {
      console.error(`LOCAL_GITHUB_REPOSITORY does not exist: ${local}`);
      return false;
    }
    return true;
  }

  console.error("LOCAL_GITHUB_REPOSITORY and REMOTE_GITHUB_REPOSITORY must both be set.");
  console.error("LOCAL_GITHUB_REPOSITORY is the clone on this machine.");
  console.error("REMOTE_GITHUB_REPOSITORY is the clone on the compute node.");
  if (localMissing) console.error("LOCAL_GITHUB_REPOSITORY is missing.");
  if (remoteMissing) console.error("REMOTE_GITHUB_REPOSITORY is missing.");
  return false;
}

function isSafeSegment(value: string): boolean {
  return SAFE_SEGMENT.test(value);
}

function isSafePath(value: string): boolean {
  if (!value.startsWith("/") || value.includes("//")) return false;
  const segments = value.split("/").slice(1);
  return segments.length > 0 && segments.every((segment) => isSafeSegment(segment));
}

export function isSafeDatabaseName(value: string): boolean {
  return SAFE_DATABASE.test(value);
}

function trimPath(value: string): string {
  if (value.length > 1 && value.endsWith("/")) return value.replace(/\/+$/, "");
  return value;
}

export function pathMatches(fullPath: string, prefix: string): boolean {
  const full = trimPath(fullPath);
  const base = trimPath(prefix);
  return full === base || full.startsWith(`${base}/`);
}

export function pathsOverlap(left: string, right: string): boolean {
  return pathMatches(left, right) || pathMatches(right, left);
}

export function rewritePath(fullPath: string, fromPath: string, toPath: string): string | null {
  const full = trimPath(fullPath);
  const from = trimPath(fromPath);
  const to = trimPath(toPath);
  if (full === from) return to;
  if (full.startsWith(`${from}/`)) return `${to}${full.slice(from.length)}`;
  return null;
}

function endpointLabel(server: string, nfsPath: string): string {
  return `${server}:${nfsPath}`;
}

function readMoveList(value: unknown, label: string, errors: string[]): Move[] {
  if (!Array.isArray(value)) {
    errors.push(`${label} must be an array.`);
    return [];
  }

  const moves: Move[] = [];
  value.forEach((item, index) => {
    const position = `${label} move ${index + 1}`;
    const fromServer = item?.from?.server;
    const fromPath = item?.from?.path;
    const toServer = item?.to?.server;
    const toPath = item?.to?.path;
    if (typeof fromServer !== "string" || !isSafeSegment(fromServer)) {
      errors.push(`${position} needs a from.server hostname or IP.`);
    }
    if (typeof fromPath !== "string" || !isSafePath(fromPath)) {
      errors.push(`${position} needs an absolute from.path.`);
    }
    if (typeof toServer !== "string" || !isSafeSegment(toServer)) {
      errors.push(`${position} needs a to.server hostname or IP.`);
    }
    if (typeof toPath !== "string" || !isSafePath(toPath)) {
      errors.push(`${position} needs an absolute to.path.`);
    }
    if (
      typeof fromServer === "string" &&
      typeof fromPath === "string" &&
      typeof toServer === "string" &&
      typeof toPath === "string" &&
      fromServer === toServer &&
      trimPath(fromPath) === trimPath(toPath)
    ) {
      errors.push(`${position} has the same origin and destination.`);
    }
    if (
      typeof fromServer === "string" &&
      typeof fromPath === "string" &&
      typeof toServer === "string" &&
      typeof toPath === "string"
    ) {
      moves.push({
        from: { server: fromServer, path: trimPath(fromPath) },
        to: { server: toServer, path: trimPath(toPath) }
      });
    }
  });
  return moves;
}

function rejectOverlaps(moves: Move[], label: string, errors: string[]) {
  for (let i = 0; i < moves.length; i++) {
    if (pathsOverlap(moves[i].from.path, moves[i].to.path)) {
      errors.push(`${label} move ${i + 1} origin overlaps its destination.`);
    }
    for (let j = i + 1; j < moves.length; j++) {
      if (pathsOverlap(moves[i].from.path, moves[j].from.path)) {
        errors.push(`${label} origins overlap: ${moves[i].from.path} and ${moves[j].from.path}.`);
      }
      if (pathsOverlap(moves[i].from.path, moves[j].to.path)) {
        errors.push(`${label} origin ${moves[i].from.path} overlaps destination ${moves[j].to.path}.`);
      }
      if (pathsOverlap(moves[j].from.path, moves[i].to.path)) {
        errors.push(`${label} origin ${moves[j].from.path} overlaps destination ${moves[i].to.path}.`);
      }
      if (moves[i].to.path !== moves[j].to.path && pathsOverlap(moves[i].to.path, moves[j].to.path)) {
        errors.push(`${label} destinations overlap: ${moves[i].to.path} and ${moves[j].to.path}.`);
      }
    }
  }
}

export function validateConfiguration(): boolean {
  const errors: string[] = [];
  if (!isSafeSegment(USER)) errors.push("USER must contain only letters, numbers, dots, underscores, and hyphens.");
  if (!isSafeSegment(JUMP_HOST)) errors.push("JUMP_HOST is not a usable host name.");
  if (!isSafeSegment(TARGET_HOST)) errors.push("TARGET_HOST is not a usable host name.");
  if (!isSafeSegment(GIT_BRANCH)) errors.push("GIT_BRANCH is not a usable branch name.");
  if (typeof LOCAL_GITHUB_REPOSITORY !== "string" || !isSafePath(LOCAL_GITHUB_REPOSITORY)) {
    errors.push("LOCAL_GITHUB_REPOSITORY must be an absolute path.");
  }
  if (typeof REMOTE_GITHUB_REPOSITORY !== "string" || !isSafePath(REMOTE_GITHUB_REPOSITORY)) {
    errors.push("REMOTE_GITHUB_REPOSITORY must be an absolute path.");
  }
  if (typeof KUBECONFIG !== "string" || (KUBECONFIG.trim() !== "" && !isSafePath(KUBECONFIG.trim()))) {
    errors.push("KUBECONFIG must be empty or an absolute path.");
  }
  if (!isSafePath(BACKUP_MOUNT_POINT)) errors.push("BACKUP_MOUNT_POINT must be an absolute path.");
  if (!Number.isInteger(ROLLOUT_WAIT_SECONDS) || ROLLOUT_WAIT_SECONDS < 0) {
    errors.push("ROLLOUT_WAIT_SECONDS must be a whole number of seconds.");
  }
  if (MOVES === null || typeof MOVES !== "object" || Array.isArray(MOVES)) {
    errors.push("MOVES must be an object with WAL and PG_EXTRA arrays.");
  } else {
    const wal = readMoveList(MOVES.WAL, "WAL", errors);
    const extra = readMoveList(MOVES.PG_EXTRA, "PG_EXTRA", errors);
    rejectOverlaps(wal, "WAL", errors);
    rejectOverlaps(extra, "PG_EXTRA", errors);
  }

  if (errors.length === 0) return true;
  console.error("The migration configuration is not usable:");
  for (const error of errors) console.error(`- ${error}`);
  return false;
}

export function matchVolume(moves: Move[], server: string, nfsPath: string): VolumePlan {
  const fromMatches = moves.filter((move) => move.from.server === server && pathMatches(nfsPath, move.from.path));
  const toMatches = moves.filter((move) => move.to.server === server && pathMatches(nfsPath, move.to.path));

  if (fromMatches.length > 1 || (fromMatches.length > 0 && toMatches.length > 0)) {
    return { status: "unmatched", server, path: nfsPath, reason: "More than one move matches this volume." };
  }
  if (toMatches.length > 1) {
    const destination = toMatches[0].to;
    const sameDestination = toMatches.every((move) => move.to.server === destination.server && move.to.path === destination.path);
    if (!sameDestination) {
      return { status: "unmatched", server, path: nfsPath, reason: "More than one move matches this volume." };
    }
    return { status: "done", server, path: nfsPath, move: toMatches[0] };
  }
  if (fromMatches.length === 1) {
    const move = fromMatches[0];
    const nextPath = rewritePath(nfsPath, move.from.path, move.to.path);
    if (!nextPath || !isSafePath(nextPath)) {
      return { status: "unmatched", server, path: nfsPath, reason: "The rewritten path is not usable." };
    }
    return {
      status: "migrate",
      server,
      path: nfsPath,
      nextServer: move.to.server,
      nextPath,
      move
    };
  }
  if (toMatches.length === 1) {
    return { status: "done", server, path: nfsPath, move: toMatches[0] };
  }
  return { status: "unmatched", server, path: nfsPath, reason: "No move matched this volume. It will be left unchanged." };
}

export function parseDatabaseLine(line: string): DatabaseIdentity | null {
  const parts = line.split("-");
  if (parts.length < 4 || parts[2] !== "db" || parts.some((part) => !isSafeSegment(part))) {
    console.log(`Skipping ${line}. Expected a name like dc-type-db-name.`);
    return null;
  }
  const dc = parts[0];
  const type = parts[1];
  const podName = parts.slice(3).join("-");
  const fullName = `${dc}-${type}-db-${podName}`;
  return {
    line,
    dc,
    type,
    podName,
    fullName,
    branch: `${USER}/${dc}-${type}_${podName}_backup_migration`
  };
}

function manifestPaths(identity: DatabaseIdentity) {
  const directory = `production/kubernetes/manifests/${identity.dc}`;
  const stem = `${identity.dc}-${identity.type}-db-${identity.podName}`;
  return {
    statefulSetFile: `${directory}/${stem}.yaml`,
    cronJobFile: `${directory}/${stem}-pg-backup.yaml`
  };
}

export async function selectDatabases(): Promise<string[] | null> {
  if (!fileExists("list_of_DBs.txt")) {
    console.error("list_of_DBs.txt was not found.");
    return null;
  }
  if (fileExists("pods_to_be_migrated.txt")) {
    writeFileSync("pods_to_be_migrated.txt", "", "utf-8");
  }

  const lines = await readLinesFromFile("list_of_DBs.txt");
  const seen = new Set<string>();
  for (const line of lines) {
    if (seen.has(line)) {
      console.log(`Skipping duplicate entry ${line}.`);
      continue;
    }
    seen.add(line);
    const identity = parseDatabaseLine(line);
    if (!identity) continue;
    const files = manifestPaths(identity);
    const statefulSet = `${LOCAL_GITHUB_REPOSITORY}/${files.statefulSetFile}`;
    const cronJob = `${LOCAL_GITHUB_REPOSITORY}/${files.cronJobFile}`;
    if (!fileExists(statefulSet) || !fileExists(cronJob)) {
      await appendLineToFile("no_files_found.txt", line);
      console.log(`Manifests were not found for ${line}.`);
      continue;
    }
    await appendLineToFile("pods_to_be_migrated.txt", line);
  }

  if (!fileExists("pods_to_be_migrated.txt")) return [];
  return readLinesFromFile("pods_to_be_migrated.txt");
}

export async function readPreparedDatabases(): Promise<string[] | null> {
  if (!fileExists("pods_to_be_migrated.txt")) {
    console.error("pods_to_be_migrated.txt was not found. Run prepare-migration first.");
    return null;
  }
  const lines = await readLinesFromFile("pods_to_be_migrated.txt");
  if (lines.length === 0) console.log("pods_to_be_migrated.txt is empty.");
  return lines;
}

async function readYamlDocuments(filePath: string): Promise<any[] | null> {
  try {
    const content = await readFileAsString(filePath);
    return parseAllDocuments(content)
      .map((doc) => doc.toJSON())
      .filter((doc) => doc);
  } catch (error) {
    console.log(`Could not read ${filePath}.`);
    console.log(error instanceof Error ? error.message : String(error));
    return null;
  }
}

function findStatefulSet(docs: any[]): any | undefined {
  return docs.find((doc) => doc?.kind?.toLowerCase() === "statefulset");
}

function volumeByMount(statefulSet: any, mountPath: string): { name: string; server: string; path: string } | null {
  const containers = statefulSet?.spec?.template?.spec?.containers ?? [];
  let mountName = "";
  for (const container of containers) {
    const mount = (container?.volumeMounts ?? []).find((item: any) => item?.mountPath === mountPath);
    if (mount?.name) {
      mountName = mount.name;
      break;
    }
  }
  if (!mountName) return null;
  const volume = (statefulSet?.spec?.template?.spec?.volumes ?? []).find((item: any) => item?.name === mountName);
  if (typeof volume?.nfs?.server !== "string" || typeof volume?.nfs?.path !== "string") return null;
  if (!isSafeSegment(volume.nfs.server) || !isSafePath(volume.nfs.path) || !isSafeSegment(mountName)) return null;
  return { name: mountName, server: volume.nfs.server, path: trimPath(volume.nfs.path) };
}

function findCronJobVolume(docs: any[], wal: { server: string; path: string } | null, conventionalName: string): string | null {
  const cronJob = docs.find((doc) => doc?.kind?.toLowerCase() === "cronjob");
  const volumes = cronJob?.spec?.jobTemplate?.spec?.template?.spec?.volumes ?? [];
  const byNfs = wal
    ? volumes.find((volume: any) => volume?.nfs?.server === wal.server && trimPath(volume?.nfs?.path ?? "") === wal.path)
    : undefined;
  if (typeof byNfs?.name === "string" && isSafeSegment(byNfs.name)) return byNfs.name;
  const byName = volumes.find((volume: any) => volume?.name === conventionalName);
  if (typeof byName?.name === "string" && isSafeSegment(byName.name)) return byName.name;
  return null;
}

function databaseNameFromLeaf(leaf: string, dc: string, type: string): string {
  const prefix = `${dc}-${type}-db-`;
  if (leaf.startsWith(prefix) && leaf.length > prefix.length) return leaf.slice(prefix.length);
  const parts = leaf.split("-");
  if (parts.length >= 4 && parts[2] === "db") return parts.slice(3).join("-");
  return leaf;
}

export function directoryLeaf(nfsPath: string): string | null {
  const parts = trimPath(nfsPath).split("/").filter((part) => part.length > 0);
  return parts.length > 0 ? parts[parts.length - 1] : null;
}

function planVolume(moves: Move[], volume: { name: string; server: string; path: string } | null, missingReason: string): VolumePlan {
  if (moves.length === 0) return { status: "not-configured" };
  if (!volume) return { status: "missing", reason: missingReason };
  const matched = matchVolume(moves, volume.server, volume.path);
  return { ...matched, volumeName: volume.name };
}

export async function inspectDatabase(line: string): Promise<DatabasePlan | null> {
  const identity = parseDatabaseLine(line);
  if (!identity) return null;
  const files = manifestPaths(identity);
  const statefulSetDocs = await readYamlDocuments(`${LOCAL_GITHUB_REPOSITORY}/${files.statefulSetFile}`);
  const cronJobDocs = await readYamlDocuments(`${LOCAL_GITHUB_REPOSITORY}/${files.cronJobFile}`);
  if (!statefulSetDocs || !cronJobDocs) return null;

  const statefulSet = findStatefulSet(statefulSetDocs);
  if (!statefulSet) {
    console.log(`No StatefulSet was found for ${line}.`);
    return null;
  }
  const namespace = statefulSet.metadata?.namespace;
  const statefulSetName = statefulSet.metadata?.name;
  if (typeof namespace !== "string" || typeof statefulSetName !== "string" || !isSafeSegment(namespace) || !isSafeSegment(statefulSetName)) {
    console.log(`StatefulSet name or namespace is not usable for ${line}.`);
    return null;
  }

  const walVolume = volumeByMount(statefulSet, "/WAL_archive");
  const extraVolume = volumeByMount(statefulSet, "/pg_extra");
  const wal = planVolume(MOVES.WAL, walVolume, "WAL volume was not found in the manifest.");
  const extra = planVolume(MOVES.PG_EXTRA, extraVolume, "pg_extra volume was not found in the manifest.");
  if (wal.reason === "More than one move matches this volume." || extra.reason === "More than one move matches this volume.") {
    console.log(`Skipping ${line}. A volume matches more than one move.`);
    return null;
  }
  if (wal.reason === "The rewritten path is not usable." || extra.reason === "The rewritten path is not usable.") {
    console.log(`Skipping ${line}. A rewritten path is not usable.`);
    return null;
  }

  const walLeaf = wal.path ? directoryLeaf(wal.path) : null;
  const databaseName = walLeaf && wal.path ? databaseNameFromLeaf(walLeaf, identity.dc, identity.type) : identity.podName;
  const cronJobVolumeName = findCronJobVolume(
    cronJobDocs,
    wal.server && wal.path ? { server: wal.server, path: wal.path } : null,
    `${identity.fullName}-pg-backup-backup`
  );

  return {
    ...identity,
    databaseName,
    shortName: databaseName.replace(/_/g, ""),
    namespace,
    statefulSetName,
    statefulSetFile: files.statefulSetFile,
    cronJobFile: files.cronJobFile,
    wal,
    extra,
    cronJobVolumeName,
    walLeaf
  };
}

export function needsMigration(database: DatabasePlan): boolean {
  return database.wal.status === "migrate" || database.extra.status === "migrate";
}

function colorForVolume(volume: VolumePlan, text: string): string {
  if (volume.status === "done" || volume.status === "not-configured") return greenColor(text);
  return redColor(text);
}

export function printManifest(database: DatabasePlan) {
  console.log(`Database name from YAML: ${database.databaseName}`);
  console.log(`Namespace: ${greenColor(database.namespace)}`);
  console.log(`StatefulSet: ${greenColor(database.statefulSetName)}`);
  console.log(`WAL: ${describeVolume(database.wal)}`);
  console.log(`pg_extra: ${describeVolume(database.extra)}`);
  if (database.wal.status === "migrate" && !database.cronJobVolumeName) {
    console.log("Backup CronJob volume was not found. The StatefulSet will still be updated.");
  }
}

function describeVolume(volume: VolumePlan): string {
  if (volume.status === "not-configured") return "not part of this migration";
  if (volume.status === "missing") return redColor(volume.reason ?? "Volume was not found.");
  const current = endpointLabel(volume.server ?? "", volume.path ?? "");
  if (volume.status === "migrate" && volume.nextServer && volume.nextPath) {
    return `${colorForVolume(volume, current)} -> ${endpointLabel(volume.nextServer, volume.nextPath)}`;
  }
  if (volume.status === "done") return greenColor(`${current} already at the target volume`);
  return redColor(`${current}. ${volume.reason ?? "It will be left unchanged."}`);
}

export function liveIsFullyMigrated(database: DatabasePlan, live: LiveMounts): boolean {
  const walReady = MOVES.WAL.length === 0 || (live.wal !== null && matchVolume(MOVES.WAL, live.wal.server, live.wal.path).status === "done");
  const extraReady = MOVES.PG_EXTRA.length === 0 || (live.extra !== null && matchVolume(MOVES.PG_EXTRA, live.extra.server, live.extra.path).status === "done");
  return walReady && extraReady && (MOVES.WAL.length > 0 || MOVES.PG_EXTRA.length > 0);
}

export function printLiveMounts(live: LiveMounts) {
  printOneLiveMount("WAL archive mounted in the pod:", live.wal, MOVES.WAL);
  printOneLiveMount("pg_extra mounted in the pod:", live.extra, MOVES.PG_EXTRA);
}

function printOneLiveMount(title: string, mount: LiveMount | null, moves: Move[]) {
  console.log(title);
  if (!mount) {
    console.log(redColor("not mounted"));
    return;
  }
  const label = endpointLabel(mount.server, mount.path);
  if (moves.length === 0) {
    console.log(label);
    return;
  }
  const matched = matchVolume(moves, mount.server, mount.path);
  if (matched.status === "done") console.log(greenColor(label));
  else console.log(redColor(`${label} is still pending`));
}

export function walDestination(database: DatabasePlan): NfsEndpoint | null {
  if (database.wal.status === "migrate" && database.wal.nextServer && database.wal.move) {
    return { server: database.wal.nextServer, path: database.wal.move.to.path };
  }
  if (database.wal.status === "done" && database.wal.move) return database.wal.move.to;
  return null;
}

export function candidatePath(destination: NfsEndpoint, leaf: string): string {
  return endpointLabel(destination.server, `${destination.path}/${leaf}`);
}

export function parsePodTable(stdout: string): { name: string; ready: string; state: string } | null {
  const rows = stdout.trim().split("\n").filter((line) => line.trim().length > 0);
  if (rows.length < 2) return null;
  const columns = rows[1].trim().split(/\s+/);
  if (columns.length < 3 || !isSafeSegment(columns[0])) return null;
  return { name: columns[0], ready: columns[1], state: columns[2] };
}

export function parseDfLine(line: string): LiveMount | null {
  const spec = line.trim().split(/\s+/)[0] ?? "";
  const colon = spec.indexOf(":");
  if (colon <= 0) return null;
  const server = spec.slice(0, colon);
  const nfsPath = spec.slice(colon + 1);
  if (!isSafeSegment(server) || !isSafePath(nfsPath)) return null;
  return { server, path: trimPath(nfsPath) };
}

export function parseLiveMountOutput(stdout: string): LiveMounts {
  const [walText = "", extraText = ""] = stdout.split("\n---\n");
  const walLine = walText.split("\n").map((line) => line.trim()).find((line) => line.length > 0);
  const extraLine = extraText.split("\n").map((line) => line.trim()).find((line) => line.length > 0);
  return {
    wal: walLine ? parseDfLine(walLine) : null,
    extra: extraLine ? parseDfLine(extraLine) : null
  };
}

export function nonTemplateDatabaseNames(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function describeSessions(stdout: string): string | null {
  const report = formatActiveSessions(stdout);
  return report;
}

export function formatActiveSessions(stdout: string): string | null {
  try {
    const parsed = JSON.parse(stdout.trim());
    if (!Array.isArray(parsed)) return null;
    if (parsed.length === 0) return "Database is idle and can be restarted.";

    const blocks = parsed.map((session) => {
      const query = String(session?.query ?? "").trim() || "(no query text)";
      return [
        `pid ${session?.pid ?? "?"} | user ${session?.usename ?? "?"} | state ${session?.state ?? "?"}`,
        `application: ${session?.application_name ?? "?"}`,
        "query:",
        query
      ].join("\n");
    });
    return ["Database is still in use and should not be restarted.", ...blocks].join("\n\n");
  } catch {
    return null;
  }
}

export type UnexpectedDiff = {
  kind: "image" | "other";
  line: string;
};

function configuredVolumeValues(): string[] {
  const moves = [...(MOVES?.WAL ?? []), ...(MOVES?.PG_EXTRA ?? [])];
  return moves.flatMap((move: Move) => [move.from.server, move.from.path, move.to.server, move.to.path]);
}

export function unexpectedDiffLines(diff: string): UnexpectedDiff[] {
  const allowed = configuredVolumeValues().filter((value) => value.length > 1);
  const findings: UnexpectedDiff[] = [];
  for (const raw of diff.split("\n")) {
    if ((!raw.startsWith("+") && !raw.startsWith("-")) || raw.startsWith("+++") || raw.startsWith("---")) continue;
    const body = raw.slice(1);
    if (body.includes("last-applied-configuration") || body.includes("\"apiVersion\"") || body.includes("managedFields")) continue;
    if (/(resourceVersion|generation|uid|creationTimestamp)\s*:/.test(body)) continue;
    if (body.includes("\"image\"")) continue;
    if (/(^|[^"\w])image\s*:/.test(body)) {
      findings.push({ kind: "image", line: raw });
      continue;
    }
    const volumeLine = /^\s*(server|path)\s*:/.test(body);
    if (volumeLine && allowed.some((value) => body.includes(value))) continue;
    if (/^\s*nfs:\s*$/.test(body) || body.trim().length === 0) continue;
    findings.push({ kind: "other", line: raw });
  }
  return findings;
}

export function reportUnexpectedDiff(diff: string) {
  const findings = unexpectedDiffLines(diff);
  console.log("");
  if (diff.trim().length === 0) {
    console.log("kubectl diff is empty. The live objects already match the migration branch.");
    return;
  }
  if (findings.length === 0) {
    console.log("kubectl diff only shows the expected NFS server and path changes.");
    return;
  }
  const imageChanges = findings.filter((finding) => finding.kind === "image");
  console.log(redColor("WARNING: kubectl diff contains changes that are not NFS server or path updates."));
  console.log("The pull request is expected to change only volume servers and paths.");
  console.log("kubectl diff compares that manifest with the live object. Anything else listed here is already different in the cluster.");
  if (imageChanges.length > 0) {
    console.log(redColor("An image change will set the running database to the image stored in the manifest and can take it down."));
  }
  console.log("Read every line below before applying.");
  console.log("");
  for (const finding of findings) {
    console.log(finding.kind === "image" ? redColor(finding.line) : finding.line);
  }
}

function yqAssignment(kind: "StatefulSet" | "CronJob", volumeName: string, field: "server" | "path", value: string): string {
  const volumes = kind === "StatefulSet"
    ? ".spec.template.spec.volumes[]"
    : ".spec.jobTemplate.spec.template.spec.volumes[]";
  return `yq eval '(select(.kind == "${kind}") | ${volumes} | select(.name == "${volumeName}").nfs.${field}) = "${value}"'`;
}

export function createBranchScript(branch: string): string {
  return `
set -euo pipefail
cd ${LOCAL_GITHUB_REPOSITORY}
git fetch origin ${GIT_BRANCH}
git checkout ${GIT_BRANCH}
git reset --hard origin/${GIT_BRANCH}
if git show-ref --verify --quiet refs/heads/${branch}; then
  git branch -D ${branch}
fi
git checkout -b ${branch}
test "$(git branch --show-current)" = "${branch}"
`;
}

export function abortBranchScript(branch: string): string {
  return `
set -euo pipefail
cd ${LOCAL_GITHUB_REPOSITORY}
git reset --hard
git checkout ${GIT_BRANCH}
git branch -D ${branch}
`;
}

export function rewriteVolumesScript(database: DatabasePlan): string {
  const commands: string[] = ["set -euo pipefail", `cd ${LOCAL_GITHUB_REPOSITORY}`];
  if (database.wal.status === "migrate" && database.wal.volumeName && database.wal.nextServer && database.wal.nextPath) {
    commands.push(
      `${yqAssignment("StatefulSet", database.wal.volumeName, "server", database.wal.nextServer)} --inplace ${database.statefulSetFile}`,
      `${yqAssignment("StatefulSet", database.wal.volumeName, "path", database.wal.nextPath)} --inplace ${database.statefulSetFile}`
    );
    if (database.cronJobVolumeName) {
      commands.push(
        `${yqAssignment("CronJob", database.cronJobVolumeName, "server", database.wal.nextServer)} --inplace ${database.cronJobFile}`,
        `${yqAssignment("CronJob", database.cronJobVolumeName, "path", database.wal.nextPath)} --inplace ${database.cronJobFile}`
      );
    }
  }
  if (database.extra.status === "migrate" && database.extra.volumeName && database.extra.nextServer && database.extra.nextPath) {
    commands.push(
      `${yqAssignment("StatefulSet", database.extra.volumeName, "server", database.extra.nextServer)} --inplace ${database.statefulSetFile}`,
      `${yqAssignment("StatefulSet", database.extra.volumeName, "path", database.extra.nextPath)} --inplace ${database.statefulSetFile}`
    );
  }
  return commands.join("\n");
}

export function gitDiffScript(): string {
  return `
cd ${LOCAL_GITHUB_REPOSITORY}
git diff
`;
}

export function migrationSummary(database: DatabasePlan): string {
  const parts: string[] = [];
  if (database.wal.status === "migrate" && database.wal.nextServer && database.wal.move) {
    parts.push(`WAL to ${endpointLabel(database.wal.nextServer, database.wal.move.to.path)}`);
  }
  if (database.extra.status === "migrate" && database.extra.nextServer && database.extra.move) {
    parts.push(`pg_extra to ${endpointLabel(database.extra.nextServer, database.extra.move.to.path)}`);
  }
  return parts.join("; ");
}

export function commitAndOpenPullRequestScript(database: DatabasePlan): string {
  const summary = `Volume migration for database: ${database.podName}, ${migrationSummary(database)}`;
  return `
set -euo pipefail
cd ${LOCAL_GITHUB_REPOSITORY}
test "$(git branch --show-current)" = "${database.branch}"
git add -- ${database.statefulSetFile} ${database.cronJobFile}
if git diff --cached --quiet; then
  echo "Manifests already point at the target volume. Nothing to commit."
  git checkout ${GIT_BRANCH}
  git branch -D ${database.branch}
else
  git commit -m "${summary}"
  git push -u origin ${database.branch}
  gh pr create \\
    --base ${GIT_BRANCH} \\
    --head ${database.branch} \\
    --title "${summary}" \\
    --body "${summary}"
  git checkout ${GIT_BRANCH}
  echo "Opened the pull request from ${database.branch}. Local ${GIT_BRANCH} still matches origin/${GIT_BRANCH}."
fi
`;
}

export function pullDefaultBranchScript(): string {
  return `
cd ${LOCAL_GITHUB_REPOSITORY}
git checkout ${GIT_BRANCH}
git remote prune origin
git pull
git pull origin ${GIT_BRANCH}
`;
}

export function findPodScript(database: DatabasePlan): string {
  return `kubectl ${kubeconfigArg()} get po -n ${database.namespace} ${database.statefulSetName}-0`;
}

export function liveMountsScript(pod: PodRef): string {
  const kubectl = `kubectl ${kubeconfigArg()} exec -n ${pod.namespace} ${pod.name} -- df -h`;
  return `
${kubectl} | grep WAL || true
echo "---"
${kubectl} | grep pg_extra || true
`;
}

export function checkoutFeatureBranchScript(branch: string): string {
  return `
set -euo pipefail
cd ${REMOTE_GITHUB_REPOSITORY}
git checkout ${GIT_BRANCH}
git remote prune origin
git pull
git pull origin ${GIT_BRANCH}
git checkout ${branch}
`;
}

export function mountBackupScript(destination: NfsEndpoint, leaf: string): string {
  const target = `${BACKUP_MOUNT_POINT}/${leaf}`;
  return `
set -euo pipefail
sudo mkdir -p ${BACKUP_MOUNT_POINT}
sudo mount ${destination.server}:${destination.path} ${BACKUP_MOUNT_POINT}
if [ -d "${target}" ]; then
  echo "Directory already exists: ${target}"
  echo
  echo "Owner and group:"
  stat -c 'Path: %n | Owner: %U | Group: %G | Permissions: %A' "${target}"
  echo
  echo "Content:"
  ls -la "${target}"
else
  echo "Directory does not exist: ${target}"
  echo "Creating the directory..."
  sudo mkdir -p ${target}/5432
  echo "Setting owner and group to postgres:postgres"
  sudo chown --recursive postgres:postgres ${target}
  echo "Directory created successfully: ${target}"
  echo
  echo "Owner and group:"
  stat -c 'Path: %n | Owner: %U | Group: %G | Permissions: %A' "${target}"
  echo
  echo "Content:"
  ls -la "${target}"
fi
sudo umount ${BACKUP_MOUNT_POINT}
`;
}

// kubectl diff exits 1 when the manifests differ. The "|| true" keeps that result visible.
export function kubectlDiffScript(database: DatabasePlan): string {
  return `
cd ${REMOTE_GITHUB_REPOSITORY}
kubectl ${kubeconfigArg()} diff -f ${REMOTE_GITHUB_REPOSITORY}/${database.statefulSetFile} || true
echo ""
kubectl ${kubeconfigArg()} diff -f ${REMOTE_GITHUB_REPOSITORY}/${database.cronJobFile} || true
`;
}

export function databaseNamesScript(pod: PodRef): string {
  return String.raw`
set -euo pipefail
kubectl ${kubeconfigArg()} exec -i -n ${pod.namespace} ${pod.name} -- bash <<'POD_SCRIPT'
set -euo pipefail
su - postgres -c "psql -d \"postgres\" -t -A <<'SQL'
select datname
from pg_database
where datistemplate = false
  and datname not in ('postgres', 'template0', 'template1')
order by datname;
SQL"
POD_SCRIPT
`;
}

export function sessionsScript(pod: PodRef, databaseName: string): string {
  return String.raw`
set -euo pipefail
kubectl ${kubeconfigArg()} exec -i -n ${pod.namespace} ${pod.name} -- bash <<'POD_SCRIPT'
set -euo pipefail
su - postgres -c "psql -d \"${databaseName}\" -t -A <<'SQL'
select coalesce(json_agg(row_to_json(t)), '[]'::json)
from (
  select
    pid,
    usename,
    datname,
    client_addr,
    application_name,
    state,
    wait_event_type,
    wait_event,
    backend_start,
    xact_start,
    query_start,
    state_change,
    now() - xact_start as transaction_duration,
    now() - query_start as query_duration,
    now() - state_change as state_duration,
    query
  from pg_stat_activity
  where pid <> pg_backend_pid()
    and datname is not null
    and (
      state = 'active'
      or state like 'idle in transaction%'
      or xact_start is not null
    )
  order by
    datname,
    xact_start nulls last,
    query_start nulls last
) t;
SQL"
POD_SCRIPT
`;
}

export function applyStatefulSetScript(database: DatabasePlan): string {
  return `
set -euo pipefail
cd ${REMOTE_GITHUB_REPOSITORY}
kubectl ${kubeconfigArg()} apply -f ${REMOTE_GITHUB_REPOSITORY}/${database.statefulSetFile}
`;
}

export function recreateCronJobScript(database: DatabasePlan): string {
  return `
set -euo pipefail
cd ${REMOTE_GITHUB_REPOSITORY}
sleep ${ROLLOUT_WAIT_SECONDS}
kubectl ${kubeconfigArg()} delete cronjob --ignore-not-found --namespace ${database.namespace} ${database.fullName}-pg-backup
sleep 5
kubectl ${kubeconfigArg()} apply -f ${REMOTE_GITHUB_REPOSITORY}/${database.cronJobFile}
git checkout ${GIT_BRANCH}
git branch -D ${database.branch}
`;
}

export function switchWalScript(pod: PodRef, databaseName: string): string {
  return String.raw`
set -euo pipefail
kubectl ${kubeconfigArg()} exec -i -n ${pod.namespace} ${pod.name} -- bash <<'POD_SCRIPT'
set -euo pipefail
DB_NAME="${databaseName}"
VERSION_NUM=$(su - postgres -c "psql -d \"$DB_NAME\" -t -A -c 'show server_version_num;'")
VERSION_NUM=$(echo "$VERSION_NUM" | tr -d '[:space:]')
echo "Detected PostgreSQL server_version_num: $VERSION_NUM"
if [ "$VERSION_NUM" -ge 100000 ]; then
  echo "Executing pg_switch_wal()..."
  su - postgres -c "psql -d \"$DB_NAME\" -c 'select pg_switch_wal();'"
else
  echo "Executing pg_switch_xlog()..."
  su - postgres -c "psql -d \"$DB_NAME\" -c 'select pg_switch_xlog();'"
fi
POD_SCRIPT
`;
}

export function rolloutWatchCommand(pod: PodRef): string {
  return `kubectl ${kubeconfigArg()} get pod ${pod.name} -n ${pod.namespace} -w`;
}

export function printCommandResult(result: CommandResult) {
  if (result.stderr.trim()) console.log(result.stderr);
  if (result.stdout.trim()) console.log(result.stdout);
}

export function generateNotificationMessages(databases: ListedDatabase[]) {
  const fullNamesList = databases.map((database) => database.fullName).join("\n");
  const shortNamesList = databases.map((database) => database.shortName).join("\n");
  const pauseAlertsList = databases.map((database) => `!pausealerts ${database.shortName} express 1h`).join("\n");
  const resumeAlertsList = databases.map((database) => `!resumealerts ${database.shortName}`).join("\n");
  const fileContent = `Hi team, we are starting the backup migration for:

${fullNamesList}


---------------------------------------

The backup migration for these databases:

${shortNamesList}

will begin shortly. Approval from the integrations team is in place.

---------------------------------------

${pauseAlertsList}


${resumeAlertsList}
`;
  const outputPath = path.join(process.cwd(), "messages.txt");
  writeFileSync(outputPath, fileContent, "utf-8");
  console.log(`\nWrote messages.txt to ${outputPath}`);
}

export async function runOnCluster(bashScript: string): Promise<CommandResult> {
  return runBashOverDoubleSsh(JUMP_HOST, TARGET_HOST, bashScript);
}
