import {
  applyStatefulSetScript,
  candidatePath,
  checkoutFeatureBranchScript,
  confirmWithY,
  databaseNamesScript,
  directoryLeaf,
  findPodScript,
  formatActiveSessions,
  greenColor,
  inspectDatabase,
  isSafeDatabaseName,
  kubectlDiffScript,
  liveIsFullyMigrated,
  liveMountsScript,
  mountBackupScript,
  nonTemplateDatabaseNames,
  parseLiveMountOutput,
  parsePodTable,
  printCommandResult,
  printLiveMounts,
  printManifest,
  pullDefaultBranchScript,
  recreateCronJobScript,
  redColor,
  reportUnexpectedDiff,
  requireRepositoryPaths,
  rolloutWatchCommand,
  runLocalBash,
  runOnCluster,
  selectDatabases,
  sessionsScript,
  switchWalScript,
  validateConfiguration,
  walDestination,
  type PodRef
} from "./utils.ts";

type ApplyMode = "interactive" | "review" | "confirm";

function parseRunOptions(): { mode: ApplyMode; database?: string } {
  const args = process.argv.slice(2);
  const review = args.includes("--review");
  const confirm = args.includes("--confirm");
  if (review && confirm) {
    console.error("Use only one of --review or --confirm.");
    process.exit(1);
  }
  let database: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--database") {
      database = args[index + 1];
      if (!database || database.startsWith("--")) {
        console.error("--database needs the name from list_of_DBs.txt.");
        process.exit(1);
      }
      index++;
      continue;
    }
    if (arg === "--") continue;
    if (arg !== "--review" && arg !== "--confirm") {
      console.error(`Unknown argument ${arg}. Expected --review, --confirm, or --database.`);
      process.exit(1);
    }
  }
  const mode: ApplyMode = review ? "review" : confirm ? "confirm" : "interactive";
  return { mode, database };
}

function banner(title: string) {
  const line = "=".repeat(80);
  console.log(`\n\n${line}\n${title}\n${line}\n`);
}

async function main() {
  const options = parseRunOptions();
  if (!validateConfiguration() || !requireRepositoryPaths()) process.exit(1);

  const pulled = await runLocalBash(pullDefaultBranchScript());
  console.log("Fetching the latest commits from origin.");
  printCommandResult(pulled);

  const lines = await selectDatabases();
  if (lines === null) process.exit(1);
  const selected = options.database ? lines.filter((line) => line === options.database) : lines;
  if (options.database && selected.length === 0) {
    console.error(`${options.database} is not in list_of_DBs.txt or its manifests were not found.`);
    process.exit(3);
  }

  let blocked = false;

  for (const line of selected) {
    banner(line);
    const database = await inspectDatabase(line);
    if (!database) {
      blocked = true;
      continue;
    }

    console.log("Manifest on the default branch:");
    printManifest(database);

    console.log();
    console.log("Looking up the pod in the cluster.");
    const found = await runOnCluster(findPodScript(database));
    printCommandResult(found);
    const podRow = parsePodTable(found.stdout);
    let pod: PodRef | null = null;
    let live: ReturnType<typeof parseLiveMountOutput> | null = null;
    if (found.exitCode !== 0 || !podRow) {
      console.log(redColor(`Pod ${database.statefulSetName}-0 was not found in namespace ${database.namespace}.`));
      console.log("Live WAL and pg_extra mounts cannot be checked.");
      if (options.mode === "interactive") {
        console.log("Continuing will show the pull request diff and can apply that configuration.");
        if (!await confirmWithY()) continue;
      } else {
        console.log("Review continues with the manifest diff. There is no Postgres process to inspect.");
      }
    } else {
      pod = { ...podRow, namespace: database.namespace };
      console.log();
      const podLine = `Pod ${pod.name} is ${pod.state} (${pod.ready} ready) in namespace ${pod.namespace}.`;
      console.log(pod.state === "Running" ? greenColor(podLine) : redColor(podLine));

      const mounted = await runOnCluster(liveMountsScript(pod));
      if (mounted.stderr.trim()) console.log(mounted.stderr);
      live = parseLiveMountOutput(mounted.stdout);
      console.log();
      printLiveMounts(live);

      if (liveIsFullyMigrated(database, live)) {
        console.log(greenColor("Database fully migrated"));
        console.log("Continuing will apply the YAML again and recreate the backup CronJob.");
        if (options.mode === "interactive" && !await confirmWithY()) continue;
      } else {
        console.log(redColor("Database not fully migrated"));
      }
    }

    const destination = walDestination(database);
    const leaf = (live?.wal ? directoryLeaf(live.wal.path) : null) ?? database.walLeaf;
    if (destination) {
      if (!leaf) {
        console.log("Could not determine the target directory name. Skipping this database.");
        blocked = true;
        continue;
      }
      console.log(`Checking candidate path ${greenColor(candidatePath(destination, leaf))}.`);
    }

    const synced = await runOnCluster(checkoutFeatureBranchScript(database.branch));
    printCommandResult(synced);
    if (synced.exitCode !== 0) {
      console.log("Could not check out the migration branch. Skipping this database.");
      blocked = true;
      continue;
    }

    if (destination && leaf) {
      console.log(`Mounting ${destination.server}:${destination.path} so Postgres can write the backup directory.`);
      const prepared = await runOnCluster(mountBackupScript(destination, leaf));
      printCommandResult(prepared);
      if (prepared.exitCode !== 0) {
        console.log("Could not prepare the backup directory. Skipping this database.");
        blocked = true;
        continue;
      }
    }

    console.log(`\n${"-".repeat(80)}\nSessions\n${"-".repeat(80)}\n`);
    console.log(`Database name from the manifest: ${database.databaseName}`);
    let realName: string | undefined;
    if (!pod) {
      console.log("No pod is running. Session check and WAL switch will be skipped.");
    } else {
      const listed = await runOnCluster(databaseNamesScript(pod));
      if (listed.stderr.trim()) console.log(listed.stderr);
      const names = listed.exitCode === 0 ? nonTemplateDatabaseNames(listed.stdout) : [];
      if (listed.exitCode !== 0) {
        console.log("Could not list databases. Session check and WAL switch will be skipped.");
      } else if (names.length > 1) {
        console.log("More than one database matched.");
        console.log(`Using the manifest name: ${database.databaseName}`);
        if (options.mode === "interactive" && !await confirmWithY()) continue;
        realName = database.databaseName;
      } else if (names.length === 1) {
        realName = names[0];
        console.log(`Database name: ${realName}`);
      } else {
        console.log("No application database was found. Session check and WAL switch will be skipped.");
      }
      if (realName && !isSafeDatabaseName(realName)) {
        console.log(`Database name ${realName} has unsupported characters. Session check and WAL switch will be skipped.`);
        realName = undefined;
      }

      if (realName) {
        const sessions = await runOnCluster(sessionsScript(pod, realName));
        if (sessions.stderr.trim()) console.log(sessions.stderr);
        const summary = formatActiveSessions(sessions.stdout);
        if (sessions.exitCode === 0 && summary) console.log(summary);
        else console.log("Could not read database sessions.");
      }
    }

    console.log(`\n${"-".repeat(80)}\nkubectl diff\n${"-".repeat(80)}\n`);
    const diff = await runOnCluster(kubectlDiffScript(database));
    printCommandResult(diff);
    reportUnexpectedDiff(diff.stdout);

    const applyThis = options.mode === "review"
      ? false
      : options.mode === "confirm"
        ? true
        : await confirmWithY();
    if (!applyThis) {
      if (options.mode === "review") {
        console.log("Review complete. Nothing was applied.");
      } else {
        console.log(redColor("Aborting changes"));
        const target = pod?.name ?? database.statefulSetName;
        console.log(`${pod ? "Pod" : "StatefulSet"} ${redColor(target)} will not be changed. Check the manifest before trying again.`);
      }
      continue;
    }

    const applied = await runOnCluster(applyStatefulSetScript(database));
    printCommandResult(applied);
    if (applied.exitCode !== 0) {
      console.log("StatefulSet apply failed. The backup CronJob was left unchanged.");
      blocked = true;
      continue;
    }
    const watchPod = pod ?? {
      name: `${database.statefulSetName}-0`,
      namespace: database.namespace,
      ready: "0/1",
      state: "Pending"
    };
    console.log(`Watch the rollout with: ${rolloutWatchCommand(watchPod)}`);

    const recreated = await runOnCluster(recreateCronJobScript(database));
    printCommandResult(recreated);

    if (pod && realName) {
      const switched = await runOnCluster(switchWalScript(pod, realName));
      printCommandResult(switched);
    }
  }

  if (options.database && blocked) process.exit(3);
}

main().catch((error) => {
  console.error("Unexpected error:");
  console.error(error);
  process.exit(1);
});
