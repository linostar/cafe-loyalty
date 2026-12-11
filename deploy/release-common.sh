#!/usr/bin/env bash
# Shared by deploy.sh, rollback.sh and pg-upgrade.sh, which source it (README, Deploying); it does nothing on its own. An environment's
# releases are recorded in /srv/cafe-loyalty/<environment>/releases.log, one line each: time (UTC), what happened
# (deploy, rollback, fallback: now running; failed: refused or not ready), commit and image digest.
if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  echo "release-common.sh is part of deploy.sh, rollback.sh and pg-upgrade.sh; run one of those." >&2
  exit 1
fi

readonly APP=cafe-loyalty
readonly COMPOSE_FILE=/opt/$APP/compose.yaml
readonly SRV_DIR=/srv/$APP
readonly CONF_DIR=/etc/$APP
# Seconds a restarted server has to become ready (AC 52); a test may shorten it (sudo never passes it on).
readonly READY_TIMEOUT=${RELEASE_READY_TIMEOUT:-120}
# Seconds a restarted worker must then keep running without a restart.
readonly WORKER_SETTLE=10
# Releases whose images and web builds stay on the VPS (the newest recorded); a rollback pulls an older one again.
readonly KEEP_RELEASES=5

fail() {
  echo "$SCRIPT: $*" >&2
  exit 1
}
log() { echo "$SCRIPT: $*"; }

# The value of setting $2 in env file $1 (empty when unset).
env_value() { sed -n "s/^$2=//p" "$1" | tail -n 1; }

# Checks environment $1 and takes its release lock, setting dir, project, repo and releases.
load_environment() {
  env=$1
  [[ $EUID -eq 0 ]] || fail "run as root (sudo)."
  [[ $READY_TIMEOUT =~ ^[1-9][0-9]{0,3}$ ]] || fail "RELEASE_READY_TIMEOUT must be a number of seconds."
  dir=$SRV_DIR/$env
  [[ -f $dir/.env && -f $dir/app.env && -f $dir/database.env && -d $dir/web ]] ||
    fail "$dir lacks .env, app.env, database.env or web/; run provision.sh."
  [[ -f $COMPOSE_FILE ]] || fail "$COMPOSE_FILE is missing; run provision.sh."
  project=$(env_value "$dir/.env" COMPOSE_PROJECT_NAME)
  [[ -n $project ]] || fail "$dir/.env has no COMPOSE_PROJECT_NAME; run provision.sh."
  repo=$(env_value "$CONF_DIR/deploy.conf" IMAGE_REPOSITORY)
  [[ -n $repo ]] || fail "$CONF_DIR/deploy.conf has no IMAGE_REPOSITORY; run provision.sh."
  releases=$dir/releases.log
  # A run goes on when whoever started it goes away (the release job's SSH session ends on a timeout or a cancel): a
  # deploy stopped between restarting the containers and recording the outcome would leave releases.log naming a
  # release that no longer runs. Its output also goes to release-output.log, which tee keeps writing once the session's
  # end of the pipe is gone. Root only: a run's output may show settings and data.
  trap '' HUP PIPE
  touch "$dir/release-output.log" && chmod 0600 "$dir/release-output.log"
  exec > >(tee -p -a "$dir/release-output.log") 2>&1
  # One deploy, rollback or PostgreSQL upgrade of an environment at a time.
  exec 8>"$dir/.release.lock"
  flock -w 600 8 || fail "another deploy or rollback of $env is still running."
  echo "=== $(date -u +%Y-%m-%dT%H:%M:%SZ) $SCRIPT.sh $env"
}

# Docker Compose for this environment, with image $1 as APP_IMAGE.
compose() {
  local image=$1
  shift
  APP_IMAGE=$image docker compose --project-directory "$dir" -f "$COMPOSE_FILE" "$@"
}

# Reads the environment's database volume with the Compose file's PostgreSQL image (image $1 is APP_IMAGE): sets
# pg_major (that image's major version), pg_active (the major versions whose data is in use: <major>/docker), pg_aside
# (those whose data pg-upgrade.sh renamed: <major>/docker-before-upgrade), both space separated, and pg_upgraded (yes
# when pg-upgrade.sh finished moving the data to pg_major). Each major version keeps its data in its own directory of
# the volume, and a new major version's image refuses to start while another one's <major>/docker is there.
read_postgres_volume() {
  local lines
  # shellcheck disable=SC2016 # The container's shell expands these.
  lines=$(compose "$1" run --rm --no-deps -T --entrypoint sh postgres -c '
    echo "$PG_MAJOR"
    if [ -e "/var/lib/postgresql/$PG_MAJOR/.upgraded" ]; then echo yes; else echo no; fi
    for found in /var/lib/postgresql/*/docker/PG_VERSION; do if [ -f "$found" ]; then printf "active "; cat "$found" || exit 1; fi; done
    for found in /var/lib/postgresql/*/docker-before-upgrade/PG_VERSION; do if [ -f "$found" ]; then printf "aside "; cat "$found" || exit 1; fi; done' </dev/null) ||
    fail "cannot read the $env database volume."
  pg_major=$(sed -n 1p <<<"$lines")
  pg_upgraded=$(sed -n 2p <<<"$lines")
  pg_active=$(sed -n 's/^active //p' <<<"$lines" | sort -un | tr '\n' ' ' | sed 's/ $//')
  pg_aside=$(sed -n 's/^aside //p' <<<"$lines" | sort -un | tr '\n' ' ' | sed 's/ $//')
  [[ $pg_major =~ ^[0-9]+$ && $pg_upgraded =~ ^(yes|no)$ && "$pg_active " =~ ^([0-9]+\ )*\ ?$ && "$pg_aside " =~ ^([0-9]+\ )*\ ?$ &&
    $(sed -n '3,$p' <<<"$lines" | grep -cvE '^(active|aside) [0-9]+$') -eq 0 ]] || fail "cannot read the $env database volume (got: $lines)."
}

# The major versions in use in the volume other than pg_major, space separated.
other_majors() { tr ' ' '\n' <<<"$pg_active" | grep -vx -e "$pg_major" -e '' | tr '\n' ' ' | sed 's/ $//' || true; }

# Refuses (before anything changes) to start the Compose file's PostgreSQL on a volume whose data in use is another
# major version's (the new version would not start, and the deploy would have stopped the old one), or whose upgrade to
# it did not finish (renamed data, no marker: the new version's database may be incomplete). A marker left by an earlier
# upgrade never accepts another version's data in use.
check_postgres_volume() {
  # Before the first deploy there is nothing to lose, and reading would make the volume (backup.sh skips the
  # environment only while there is none).
  local volumes other
  volumes=$(docker volume ls -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.volume=pgdata) ||
    fail "cannot list the $env database volume, so nothing was deployed."
  [[ -n $volumes ]] || return 0
  read_postgres_volume "$1"
  other=$(other_majors)
  [[ -n $other || (-n $pg_aside && $pg_upgraded != yes) ]] || return 0
  [[ -n $other ]] || fail "the upgrade of the $env database to PostgreSQL $pg_major did not finish (PostgreSQL $pg_aside data renamed, no marker), so nothing was deployed: see README, Upgrading PostgreSQL."
  fail "the $env database is PostgreSQL $other data and the Compose file runs PostgreSQL $pg_major, which does not start on it, so nothing was deployed: run /opt/$APP/bin/pg-upgrade.sh $env first (README, Upgrading PostgreSQL)."
}

record() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $1 $2 $3" >>"$releases"; }

# Recorded releases that ran, oldest first, as "commit digest" lines.
ran_releases() {
  if [[ -f $releases ]]; then awk '$2 == "deploy" || $2 == "rollback" || $2 == "fallback" { print $3 " " $4 }' "$releases"; fi
}

# The release running now as "commit digest", empty before the first deploy.
current_release() { ran_releases | tail -n 1; }

# Pulls release $1's image by digest $2 when it is not here, and checks it is that commit's.
ensure_image() {
  local ref=$repo@$2 revision
  if ! docker image inspect "$ref" >/dev/null 2>&1; then
    timeout 900 docker pull -q "$ref" >/dev/null || fail "cannot pull $ref (network or registry trouble?)."
  fi
  revision=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$ref") ||
    fail "cannot inspect $ref."
  [[ $revision == "$1" ]] || fail "$ref is the image of commit ${revision:-(none)}, not of $1."
}

# The commits of the release in image $1 (its history), which the migration gate and the rollback check read.
release_commits() {
  docker run --rm --network none --entrypoint cat "$1" /app/release-commits.txt || fail "cannot read the commits of $1."
}

# Copies release $1's dashboard and counter builds out of image $2 into web/releases/$1, unless they are there.
extract_web() {
  local target=$dir/web/releases/$1 partial=$dir/web/releases/.$1.partial container odd
  [[ -d $target ]] && return 0
  install -d -m 0755 "$dir/web/releases"
  rm -rf "$partial"
  install -d -m 0755 "$partial"
  container=$(docker create "$2") || fail "cannot create a container of $2."
  if ! docker cp "$container:/app/web/." "$partial" >/dev/null; then
    docker rm "$container" >/dev/null
    fail "cannot copy the web builds out of $2."
  fi
  docker rm "$container" >/dev/null || fail "cannot remove container $container."
  # Plain files and directories only: Caddy follows a link, and its container also holds every environment's TLS keys,
  # so a link in a staging release could serve production's. No setuid, setgid or writable-by-others modes either.
  if ! odd=$(find "$partial" ! -type f ! -type d -print -quit) || [[ -n $odd ]]; then
    rm -rf "$partial"
    fail "the web builds of $2 hold a link or a special file (or could not be read); a release holds plain files only."
  fi
  chmod -R u=rwX,go=rX "$partial" || fail "cannot set the modes of $partial."
  mv "$partial" "$target" || fail "cannot move $partial into place."
}

# Points web/dashboard and web/counter at release $1's builds, each with one rename: Caddy serves the old or the new.
# Returns 1 on a failure, after the containers changed, so the caller records it and goes back.
switch_web() {
  local app
  for app in dashboard counter; do
    # Before the first deploy: the empty directory provision.sh made.
    if [[ -d $dir/web/$app && ! -L $dir/web/$app ]] && ! rmdir "$dir/web/$app"; then
      log "$dir/web/$app is not empty."
      return 1
    fi
    if ! ln -sfn "releases/$1/$app" "$dir/web/.$app.new" || ! mv -Tf "$dir/web/.$app.new" "$dir/web/$app"; then
      log "cannot point $dir/web/$app at release $1."
      return 1
    fi
  done
}

# Runs release $1 (commit) from image digest $2: its server and worker replace the running ones, then its web builds go
# live once the server is ready. Returns 1 (having changed only the containers) when the server is not ready within
# READY_TIMEOUT seconds or the worker stops.
start_release() {
  local image=$repo@$2 started server worker state previous_worker restarts=0
  extract_web "$1" "$image"
  previous_worker=$(compose "$image" ps -q worker 2>/dev/null) || true
  started=$SECONDS
  if ! compose "$image" up -d --no-deps server worker; then
    log "the $env server and worker of $1 did not start."
    return 1
  fi
  # Polled here: Compose's --wait succeeds when its timeout ends on a server still starting.
  server=$(compose "$image" ps -q server)
  until [[ $(docker inspect --format '{{.State.Health.Status}}' "$server" 2>/dev/null) == healthy ]]; do
    if ((SECONDS - started >= READY_TIMEOUT)); then
      log "the $env server of $1 was not ready within $READY_TIMEOUT s."
      return 1
    fi
    sleep 1
  done
  local downtime=$((SECONDS - started))
  # Compose counts a restarting container as up, so the worker must stay up on its own: running, and no restart since
  # now (a worker Compose kept, as on a redeploy of the running release, may have restarted before).
  worker=$(compose "$image" ps -q worker)
  [[ -n $worker && $worker == "$previous_worker" ]] && restarts=$(docker inspect --format '{{.RestartCount}}' "$worker")
  for _ in $(seq "$WORKER_SETTLE"); do
    sleep 1
    # Status, not Running: a container waiting to be restarted still counts as running.
    state=$(docker inspect --format '{{.State.Status}} {{.RestartCount}}' "$worker" 2>/dev/null)
    if [[ $state != "running $restarts" ]]; then
      log "the $env worker of $1 stopped after it started."
      return 1
    fi
  done
  switch_web "$1" || return 1
  log "$env runs $1 (server restarted and ready in $downtime s)."
}

# The containers' states, for a failure report (their logs stay on the VPS: docker compose logs).
report_state() {
  compose "$1" ps -a --format '{{.Service}}: {{.Status}}' server worker >&2 || true
  echo "$SCRIPT: logs: sudo docker compose --project-directory $dir -f $COMPOSE_FILE logs server worker" >&2
}

# The last KEEP_RELEASES releases that ran in each releases.log given ("commit digest" lines, newest first). awk keeps
# the count and reads every line: `head -n` would close the pipe early, and under pipefail the writer's SIGPIPE (141)
# would stop the deploy silently once an environment had run more than KEEP_RELEASES releases.
kept_releases() {
  local log
  for log in "$@"; do
    if [[ -f $log ]]; then
      awk '$2 != "failed" { print $3 " " $4 }' "$log" | tac | awk -v keep="$KEEP_RELEASES" '!seen[$0]++ && ++kept <= keep'
    fi
  done
}

# Removes the images and web builds of all but the last KEEP_RELEASES releases recorded in each environment (the
# environments share images).
prune_releases() {
  local keep path digest
  keep=$(kept_releases "$SRV_DIR"/*/releases.log)
  for path in "$dir"/web/releases/*; do
    [[ -d $path ]] || continue
    grep -q "^$(basename "$path") " <<<"$keep" || rm -rf "$path"
  done
  while read -r digest; do
    [[ -z $digest || $digest == '<none>' ]] && continue
    # An image a container still uses stays (docker refuses).
    grep -q " $digest\$" <<<"$keep" || docker image rm "$repo@$digest" >/dev/null 2>&1 || true
  done < <(docker image ls --digests --format '{{.Digest}}' "$repo" | sort -u)
}
