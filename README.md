# Apply a prepared NFS migration

This directory applies a migration that already has a branch on the remote. It does not open the pull request. Ansible is only the wrapper: it runs `pnpm run apply` once to show the review, asks one question per database, and runs `pnpm run apply` again to apply that database. The checks, the mount, the diff, and the apply stay in the TypeScript script.

## Before you run it

Edit `constants.js` and `list_of_DBs.txt` for your region. `list_of_DBs.txt` has one `dc-type-db-name` per line. Blank lines and lines that start with `#` are ignored.

The migration branch `USER/dc-type_name_backup_migration` must already exist on the remote. This playbook does not create it.

On the machine where you run the playbook you need Node.js 24.14.0, pnpm, bash, git, yq 4 (Mike Farah, `yq eval`), and an OpenSSH client that can reach `JUMP_HOST` and from there `TARGET_HOST`. `jq` is not used. Install dependencies from this directory:

```bash
pnpm install
```

Ansible runs on that same machine. The playbook targets `localhost` and the script still does the SSH jump itself.

```bash
ansible-playbook playbook.yml
```

You can also run one pass by hand:

```bash
pnpm run apply -- --review --database den-prod-db-orders
pnpm run apply -- --confirm --database den-prod-db-orders
```

`--review` stops after the diff. `--confirm` applies without asking. Using neither flag keeps the questions in the terminal. Do not pass both flags.

## What you see for each database

The playbook prints a blank gap and the database name, then the review, then one prompt. The review is the same text `pnpm run apply -- --review` prints in the terminal, including `kubectl diff`. The review is divided in the same order every time:

1. The manifest on the default branch, and whether WAL and `pg_extra` still need to move.
2. The pod state, or a clear line when the pod does not exist.
3. The live NFS mounts, when the pod exists.
4. Sessions. `Database is idle and can be restarted.` means no other session is active or inside a transaction. `Database is still in use and should not be restarted.` is followed by each session: pid, user, state, application, and the query text. Read that query before you continue. A backup, a migration, or a long transaction here is a reason to leave the database unchanged.
5. `kubectl diff`, then one verdict line.

Type `yes` to apply that database. Any other answer leaves it unchanged and the playbook moves to the next name. A review that cannot check out the migration branch or prepare the backup directory does not ask; that database is left unchanged.

## WARNING: kubectl diff can contain more than the pull request

The pull request compares two versions of the YAML in git. A normal migration pull request changes only the NFS server and the NFS path of the WAL volume, the backup CronJob, and, when configured, `pg_extra`.

`kubectl diff` compares the manifest on the migration branch with the object that is live in the cluster. Those are different comparisons. The live object can carry a value that git does not have. Applying the manifest writes the git value onto the cluster.

The script treats a changed `server` or `path` as expected only when that value belongs to a move in `constants.js`. Every other added or removed line is printed under this banner:

```text
WARNING: kubectl diff contains changes that are not NFS server or path updates.
```

An `image:` line is called out again, in red:

```text
An image change will set the running database to the image stored in the manifest and can take it down.
```

This has happened. The pull request showed only volumes and IPs, and `kubectl diff` also showed a different `image`. Applying that diff restarted the database on the image from the manifest and broke it. `kubectl.kubernetes.io/last-applied-configuration` is ignored on purpose, because that annotation repeats the whole object and would hide a real `image:` change inside a JSON line.

When the review contains `WARNING`, do not type `yes` until every listed line is explained. An image line means: stop, compare the running image with the image in the manifest, and fix the manifest or the cluster before applying. The same care applies to any other unexpected line: command, environment, resources, replicas, or a path that is not one of the configured volume moves.

`kubectl diff only shows the expected NFS server and path changes.` means the script did not find those extra lines. It is not a promise that the apply is harmless. The session block above it is still required reading. `kubectl diff is empty` means the live objects already match the migration branch.

`--confirm` applies exactly the manifest that the review just printed. It does not ask again. The pause in the playbook is the only question.
