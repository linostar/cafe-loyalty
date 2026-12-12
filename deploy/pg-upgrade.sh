#!/usr/bin/env bash
# Moves one environment's database to the major version of the Compose file's PostgreSQL image (README, Upgrading
# PostgreSQL): `pg-upgrade.sh <production|staging>`, as root, after provision.sh installed a Compose file with a new
# major version. With the server and worker stopped: a pre-deploy backup (backup.sh) of the running PostgreSQL, then the
# old version's data directory is renamed (<old>/docker-before-upgrade: the new version's image refuses to start next
# to an <old>/docker), and the new version starts on its own, empty directory of the volume, gets the backup's roles
# and database, the role passwords (the release's bootstrap) and must hold the same rows in every table; then the
# running release starts again. The old version's data is not changed, so on any failure its directory is renamed
# back, the old version starts again on it and the release runs as before. Does nothing when the environment's
# database is on that version already.
set -euo pipefail

SCRIPT=pg-upgrade
# shellcheck source=deploy/release-common.sh source-path=SCRIPTDIR
. "$(dirname "${BASH_SOURCE[0]}")/release-common.sh"

[[ $# -eq 1 && ($1 == production || $1 == staging) ]] || fail "usage: pg-upgrade.sh <production|staging>"
load_environment "$1"

current=$(current_release)
[[ -n $current ]] || fail "$env has no release yet; a first deploy makes the database on the new version."
commit=${current% *} digest=${current#* }
image=$repo@$digest
ensure_image "$commit" "$digest"

read_postgres_volume "$image"
old=$(other_majors)
if [[ -z $old ]]; then
  [[ -z $pg_aside || $pg_upgraded == yes ]] ||
    fail "an earlier pg-upgrade.sh did not finish (PostgreSQL $pg_aside data renamed, no marker): go back as in README, Upgrading PostgreSQL, then run this again."
  log "the $env database is on PostgreSQL $pg_major already; nothing to do."
  exit 0
fi
[[ $old =~ ^[0-9]+$ ]] || fail "the $env database volume holds data of PostgreSQL $old; move one version at a time by hand."

user=$(env_value "$dir/database.env" POSTGRES_USER)
database=$(env_value "$dir/database.env" DATABASE_NAME)
PGPASSWORD=$(env_value "$dir/database.env" POSTGRES_PASSWORD)
export PGPASSWORD
[[ -n $user && -n $database && -n $PGPASSWORD ]] || fail "$dir/database.env lacks POSTGRES_USER, POSTGRES_PASSWORD or DATABASE_NAME."
postgres_container() {
  docker ps "$@" -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=postgres
}
running=$(postgres_container -a)
[[ -n $running && $running != *$'\n'* ]] || fail "the $env PostgreSQL container is missing (or there are several)."
[[ $(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$running" | sed -n 's/^PG_MAJOR=//p') == "$old" ]] ||
  fail "the $env PostgreSQL container is not version $old, whose data the volume holds."
# An earlier run stopped before it renamed the old data (the machine went down): the old version starts again here.
if [[ $(docker inspect --format '{{.State.Running}}' "$running") != true ]]; then
  log "starting the stopped PostgreSQL $old of $env."
  docker start "$running" >/dev/null || fail "cannot start the $env PostgreSQL $old."
  for _ in $(seq 120); do
    [[ $(docker inspect --format '{{.State.Health.Status}}' "$running") == healthy ]] && break
    sleep 1
  done
  [[ $(docker inspect --format '{{.State.Health.Status}}' "$running") == healthy ]] || fail "the $env PostgreSQL $old did not get healthy."
fi
old_image=$(docker inspect --format '{{.Config.Image}}' "$running")

# Room for the new version's copy of the data and the dump, with a margin.
# shellcheck disable=SC2016 # The container's shell expands these.
read -r used free < <(docker exec "$running" sh -c \
  'echo "$(du -sk "/var/lib/postgresql/$PG_MAJOR" | cut -f1) $(df -Pk /var/lib/postgresql | awk "NR == 2 { print \$4 }")"' || true)
[[ $used =~ ^[0-9]+$ && $free =~ ^[0-9]+$ ]] || fail "cannot read the size of the $env database."
((free >= 2 * used + 1048576)) ||
  fail "the $env database takes $((used / 1024)) MiB and the disk has $((free / 1024)) MiB free; free at least $(((2 * used + 1048576) / 1024)) MiB first."

# The old version, as it ran: the Compose file with the old image.
override=$(mktemp)
trap 'rm -f "$override"' EXIT
printf '%s\n' services: '  postgres:' "    image: $old_image" >"$override"
old_compose() { APP_IMAGE=$image docker compose --project-directory "$dir" -f "$COMPOSE_FILE" -f "$override" "$@"; }
on_volume() { compose "$image" run --rm --no-deps -T --entrypoint sh postgres -c "$1" </dev/null; }
old_data=/var/lib/postgresql/$old/docker aside=/var/lib/postgresql/$old/docker-before-upgrade
remove_new_data() { on_volume "rm -rf /var/lib/postgresql/$pg_major"; }
# A run stopped half way (the machine went down) leaves the old data renamed: this run would not find it.
on_volume "[ ! -e $aside ]" ||
  fail "$aside exists: an earlier pg-upgrade.sh did not finish. Rename it back to $old_data and remove /var/lib/postgresql/$pg_major (README, Upgrading PostgreSQL), then run this again."

switched=no
# Puts the environment back as it was (the old version on its untouched data, the release running) and fails with $1.
go_back() {
  log "$1; going back to PostgreSQL $old."
  if [[ $switched == yes ]]; then
    compose "$image" stop server worker postgres || true
    # The marker first: without it, deploy.sh never takes the new directory for the database.
    on_volume "rm -f /var/lib/postgresql/$pg_major/.upgraded" ||
      fail "$1, and the upgrade's marker cannot be removed: $env is down. Remove /var/lib/postgresql/$pg_major by hand (README, Upgrading PostgreSQL)."
    remove_new_data || log "cannot remove /var/lib/postgresql/$pg_major from the $env volume; remove it before a new try."
    on_volume "if [ -d $aside ] && [ ! -e $old_data ]; then mv $aside $old_data; fi; [ -d $old_data ]" ||
      fail "cannot rename $aside back to $old_data in the $env volume: $env is down (README, Upgrading PostgreSQL)."
    old_compose up -d --wait --wait-timeout 300 postgres || fail "PostgreSQL $old did not start again: $env is down."
  fi
  if start_release "$commit" "$digest"; then
    fail "$1, so $env is back on PostgreSQL $old with its data as before the upgrade."
  fi
  report_state "$image"
  fail "$1, and $commit did not get ready again on PostgreSQL $old: $env is down."
}

# Row counts of every table of schemas app and meta, in container $1: they must not change.
row_counts() {
  docker exec -e PGPASSWORD "$1" psql -X -At -v ON_ERROR_STOP=1 -h localhost -U "$user" -d "$database" -c \
    "SELECT string_agg(format('%s.%s %s', table_schema, table_name, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text), ', ' ORDER BY table_schema, table_name) FROM information_schema.tables WHERE table_schema IN ('app', 'meta') AND table_type = 'BASE TABLE'"
}

log "moving the $env database from PostgreSQL $old to $pg_major; $env is down until it is done."
compose "$image" stop server worker || go_back "the $env server and worker did not stop"
before=$(row_counts "$running") || go_back "cannot count the rows of the $env database"
"/opt/$APP/bin/backup.sh" "$env" predeploy || go_back "the pre-deploy backup failed"
backup=$(find "$dir/backups" -mindepth 1 -maxdepth 1 -type d -name '*-predeploy' | sort | tail -n 1)
[[ -f $backup/roles.sql && -f $backup/database.dump ]] || go_back "the pre-deploy backup is not complete"

switched=yes
compose "$image" stop postgres || go_back "PostgreSQL $old did not stop"
# What an earlier try left there (not finished: no .upgraded).
remove_new_data || go_back "cannot empty /var/lib/postgresql/$pg_major"
on_volume "mv $old_data $aside" || go_back "cannot rename $old_data"
compose "$image" up -d --wait --wait-timeout 120 postgres || go_back "PostgreSQL $pg_major did not start"
new=$(postgres_container)
# Their errors can quote a row's data, so they are not logged (as in restore-test.sh): rerun by hand to see them.
grep -vx "CREATE ROLE $user;" "$backup/roles.sql" |
  docker exec -i -e PGPASSWORD "$new" psql -X -q -v ON_ERROR_STOP=1 -h localhost -U "$user" -d postgres >/dev/null 2>&1 ||
  go_back "cannot restore the roles of $(basename "$backup")"
docker exec -e PGPASSWORD "$new" dropdb -h localhost -U "$user" --force --if-exists "$database" ||
  go_back "cannot drop the empty database PostgreSQL $pg_major made"
docker exec -i -e PGPASSWORD "$new" pg_restore -h localhost -U "$user" --create --exit-on-error -d postgres \
  <"$backup/database.dump" 2>/dev/null || go_back "cannot restore $(basename "$backup") (rerun pg_restore by hand to see why)"
# The role passwords: the dump has none.
compose "$image" run --rm -T bootstrap </dev/null || go_back "the database bootstrap failed"
after=$(row_counts "$new") || go_back "cannot count the rows of the restored database"
[[ $after == "$before" ]] || go_back "the restored database does not hold the same rows"
docker exec "$new" touch "/var/lib/postgresql/$pg_major/.upgraded" || go_back "cannot mark the upgrade as done"

# From here the release takes writes on the new version: going back would lose them, so a failure keeps the database.
if ! start_release "$commit" "$digest"; then
  report_state "$image"
  fail "the $env database is on PostgreSQL $pg_major, but $commit did not get ready on it: $env is down. The database stays on PostgreSQL $pg_major, as the release may have written to it (README, Upgrading PostgreSQL)."
fi
log "the $env database is on PostgreSQL $pg_major. The data of PostgreSQL $old stays in $aside of the volume until you remove it (README, Upgrading PostgreSQL)."
