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
# The sealed engine resolvers look in their own node_modules. Legacy deploy
# puts each engine's declared dependencies two levels above its package.
RUN set -eu; for engine in engine-phaser-2d engine-three-3d; do \
      (cd -P "/app/node_modules/@pressmake/$engine"; \
       for dep in $(node -p 'Object.keys(require("./package.json").dependencies).join(" ")'); do \
         test -s "../../$dep/package.json"; \
         mkdir -p "node_modules/$(dirname "$dep")"; \
         ln -sr "../../$dep" "node_modules/$dep"; \
         test -s "node_modules/$dep/package.json"; \
       done); \
    done

FROM node:22.23.3-bookworm-slim
WORKDIR /app
COPY --from=build /app ./
RUN ln -s /usr/local/bin/node /usr/bin/node && /usr/bin/node --version \
 && mkdir -p /input /out /toolchain && chmod 0555 /toolchain
USER node
ENTRYPOINT ["node"]
CMD ["/app/dist/index.js"]
