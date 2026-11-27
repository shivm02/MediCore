# MediCore Secure Deployment Guide (Assessment 14)

- **Network Isolation:** PostgreSQL and Redis run exclusively on the internal `backend` Docker network with no host-published ports.
- **HTTPS & Reverse Proxy:** Terminate TLS 1.3 at Nginx (`infra/nginx.conf`) with HSTS enabled.
- **Secrets Management:** Inject `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, and `DATABASE_URL` via cloud secret manager or CI/CD encrypted secrets—never commit `.env`.
- **Backup & Restore Validation:** Run `./scripts/backup.sh` on a daily cron schedule and verify restore monthly into a staging database using `./scripts/restore.sh`.
- **Incident Contacts:** On-call Engineering Lead (`oncall@medicore.local`), Security & Privacy Officer (`security@medicore.local`).
