#!/usr/bin/env bash
set -euo pipefail
BACKUP_FILE="${1:?Usage: ./scripts/restore.sh <path-to-backup.sql.gz>}"
gunzip -c "$BACKUP_FILE" | docker compose exec -T postgres psql -U "${POSTGRES_USER:-medicore}" "${POSTGRES_DB:-medicore}"
echo "Restore completed from $BACKUP_FILE"
