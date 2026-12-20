# Build with the workspace root as context. The supervisor supplies isolation.
FROM node:22.23.3-bookworm AS build
WORKDIR /src
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/ packages/
COPY apps/studio-runner/ apps/studio-runner/
RUN --mount=type=cache,target=/pnpm/store pnpm install --store-dir /pnpm/store --frozen-lockfile --filter @pressmake/studio-runner... --filter press-make
RUN pnpm --filter @pressmake/studio-runner... build
RUN --mount=type=cache,target=/pnpm/store pnpm --store-dir /pnpm/store --filter @pressmake/studio-runner deploy --prod --legacy /app
RUN test -f /app/dist/index.js && test -f /app/node_modules/@pressmake/protocol/dist/play/index.js

FROM node:22.23.3-bookworm-slim
WORKDIR /app
COPY --from=build /app ./
USER node
ENTRYPOINT ["node"]
CMD ["/app/dist/index.js"]
