export const USER = "egarciamaya";
export const JUMP_HOST = "ssh1-den";
export const TARGET_HOST = "den-r11-u21";
export const GIT_BRANCH = "main";
// Clone on the machine that runs this script. The review reads manifests here.
export const LOCAL_GITHUB_REPOSITORY = "/home/edgar/Madallia/pg-scripts";
// Clone on the host in TARGET_HOST. apply runs git and kubectl against this path.
export const REMOTE_GITHUB_REPOSITORY = "/home/edgar/pg-scripts";
// Empty uses the default kubeconfig (~/.kube/config). A path adds --kubeconfig.
export const KUBECONFIG = "";
export const BACKUP_MOUNT_POINT = "/mnt/mdbs_backups/backup_tmp1";
export const ROLLOUT_WAIT_SECONDS = 40;

// WAL is compared only with /WAL_archive and the backup CronJob.
// PG_EXTRA is compared only with /pg_extra.
// A move replaces from.path with to.path and keeps the rest of the path.
// An empty list leaves that volume unchanged.
export const MOVES = {
  WAL: [
    {
      from: { server: "192.168.122.215", path: "/mdbs_backup1" },
      to: { server: "192.168.122.215", path: "/vol/dbbackup_vol" }
    }
  ],
  PG_EXTRA: []
};
