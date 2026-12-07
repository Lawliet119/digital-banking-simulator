# syntax=docker/dockerfile:1
# One image, two ECS services: the same image runs as `api` or `worker` depending on APP_ROLE.
#   docker build -t dbs-backend backend
#   docker run -e APP_ROLE=api    -e DATABASE_URL=â€¦ dbs-backend
#   docker run -e APP_ROLE=worker -e DATABASE_URL=â€¦ dbs-backend
#
# The base image is pinned by tag AND digest (BL-244), so a new upstream push cannot change the
# image (or turn `image-scan` red on an unrelated PR) overnight. Keep both FROM lines on the same
# digest. Dependabot (docker ecosystem on /backend) opens the bump PR weekly; to bump by hand see
# docs/components/ci-cd/scan-results.md ("Ghim digest base image").

FROM node:24-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS build
COPY nest-cli.json tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54 AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# Node does not trust the Amazon RDS CA by default, so the AWS bundle is part of the image and the
# task sets DATABASE_SSL=true and DATABASE_SSL_CA_PATH to this path. The checksum pins the file: if
# AWS publishes a new bundle the build fails loudly; refresh the hash as described in
# infra/terraform/README.md (RDS section). Never disable certificate verification to get around a
# connection error.
ADD --checksum=sha256:90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b --chmod=0444 \
  https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/rds/global-bundle.pem
# The runtime only runs `node` (CMD and the migration task call node directly), so the npm, npx and corepack
# bundled with the base image are removed: they carry their own dependencies (brace-expansion, undici) with
# HIGH CVEs that the image scan in CI blocks (DBS-155). The build stages keep npm.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
  /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
# Some packages in the base image lag the Alpine repository, and image-scan blocks them (HIGH, fixed
# version available): OpenSSL (CVE-2026-107494, CVE-2026-124709, fixed in 3.5.10-r0) and BusyBox
# (CVE-2026-140044, fixed in 1.37.0-r32). Upgrade only these packages, as root, before dropping
# privileges. Delete a package from this step once the pinned base digest already ships its fixed version.
RUN apk upgrade --no-cache libcrypto3 libssl3 busybox busybox-binsh
# Never run as root. The `node` user ships with the official image.
USER node
EXPOSE 3000
# No HEALTHCHECK here on purpose: the `api` service is checked by the load balancer
# (GET /health/ready) and the `worker` service has no HTTP port, so each ECS service defines
# its own check. Migrations are a separate pipeline step (npm run migration:run:prod):
#   docker run â€¦ dbs-backend node ./node_modules/typeorm/cli.js -d dist/database/data-source.js migration:run
CMD ["node", "dist/main.js"]
