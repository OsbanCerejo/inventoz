# Nightly encrypted database backup. Runbook: ops/db-backup/README.md
# Easypanel: an App service from this repository, Build type Dockerfile, Build path /ops/db-backup.
#
# The MySQL image gives the same mysqldump as the production server (8.4.8) plus gpg; Node runs the job.
# Nothing is installed from the network at build time.
FROM node:24-bookworm-slim AS node

FROM mysql:8.4.8
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY backup.js /app/backup.js
COPY lib /app/lib
# Runs as the image's unprivileged mysql user; scratch files go to /tmp and are removed after each run.
USER mysql
ENTRYPOINT ["node", "/app/backup.js"]
CMD []
