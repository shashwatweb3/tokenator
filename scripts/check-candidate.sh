#!/usr/bin/env bash
# Run only on the isolated Ubuntu CI runner. No deployment or network accounts.
set -euo pipefail
if [[ ${GITHUB_ACTIONS:-} != true || ${CANDIDATE_RUNNER:-} != github-hosted ]]; then
  echo "Candidate checks require a GitHub-hosted runner." >&2
  exit 1
fi
cd "$(dirname "$0")/.."
scratch=$(mktemp -d "$RUNNER_TEMP/candidate.XXXXXXXX")
export RC_CORPUS_OUT="$scratch/names.tsv" G5_CORPUS_OUT="$scratch/g5.tsv"
(
  cd contracts/launchpad
  ./scripts/build-vendor-wasm.sh
  TOKENATOR_RELEASE_WASM=1 cargo test --workspace --release --locked
)
test -s "$RC_CORPUS_OUT"
test -s "$G5_CORPUS_OUT"
export NAMES_PARITY_CORPUS="$RC_CORPUS_OUT" G5_CORPUS="$G5_CORPUS_OUT"
corepack enable
corepack prepare pnpm@10.24.0 --activate
for service in devnet voucher-server frontend; do
  (
    cd "$service"
    pnpm install --frozen-lockfile
    pnpm exec tsc --noEmit
    pnpm test
  )
done
(cd frontend && pnpm lint && pnpm build)
(cd pinata-proxy && npm ci && npm run build && npm test)
cd indexer
npm ci
npm run build
# Private cluster in this job only. Fail if the port is occupied.
export PATH="$(pg_config --bindir):$PATH"
unset DB_URL DATABASE_URL PGHOSTADDR PGSERVICE PGSERVICEFILE
export DB_HOST=127.0.0.1 DB_PORT=55432 DB_USER=g5 DB_NAME=g5 DB_PASS=x G5_PG_PORT=55432
export PGHOST="$DB_HOST" PGPORT="$DB_PORT" PGUSER="$DB_USER" PGDATABASE="$DB_NAME"
initdb -D "$scratch/db" -U g5 -A trust
pg_ctl -D "$scratch/db" -o "-h 127.0.0.1 -k $scratch -p $PGPORT" -l "$scratch/postgres.log" -w start
trap 'pg_ctl -D "$scratch/db" -m fast -w stop' EXIT
createdb -h "$PGHOST" -U g5 g5
./node_modules/.bin/squid-typeorm-migration apply
psql -X -v ON_ERROR_STOP=1 -1 -f test/seed-gateway.sql
node --test --test-concurrency=1 --test-reporter=tap test/*.test.mjs test/*.test.cjs | tee "$scratch/indexer.tap"
grep -qx '# skipped 0' "$scratch/indexer.tap"
test "$(grep -c '^ok .*\[pg\]' "$scratch/indexer.tap")" -eq 2
