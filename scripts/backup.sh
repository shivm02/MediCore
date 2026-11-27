#!/usr/bin/env bash
set -euo pipefail
TIMESTAMP=$(date -u +"%Y%m%dT%H%M%SZ")
mkdir -p ./backups
docker compose exec -T postgres pg_dump -U "${POSTGRES_USER:-medicore}" "${POSTGRES_DB:-medicore}" | gzip > "./backups/medicore_${TIMESTAMP}.sql.gz"
echo "Backup saved to ./backups/medicore_${TIMESTAMP}.sql.gz"
