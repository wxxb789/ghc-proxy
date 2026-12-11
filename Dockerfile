FROM oven/bun:1.4.0-alpine@sha256:07235578f79ef8c6f97d94aee7938e76f5cdba5f21ae5dbfdd3d3d38058437eb AS builder
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY tsconfig.json tsdown.config.ts ./
COPY scripts/build-msc-auth.mjs scripts/build-ui.ts ./scripts/
COPY scripts/lib ./scripts/lib
COPY src ./src
COPY ui ./ui
RUN bun run build
# Source maps are ~2x the shipped code and are never read from the image.
RUN find dist -name '*.map' -delete

FROM oven/bun:1.4.0-alpine@sha256:07235578f79ef8c6f97d94aee7938e76f5cdba5f21ae5dbfdd3d3d38058437eb AS runner
WORKDIR /app
ENV NODE_ENV=production \
    HOME=/home/bun

RUN mkdir -p /home/bun/.local/share/ghc-proxy \
  && chown -R bun:bun /home/bun

COPY --from=builder --chown=bun:bun /app/dist ./dist
COPY --chown=bun:bun entrypoint.sh /entrypoint.sh
RUN chmod 755 /entrypoint.sh

EXPOSE 4141

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e "import { readFile } from 'node:fs/promises'; import { domainToASCII } from 'node:url'; let hostname = 'localhost'; try { const config = JSON.parse(await readFile((process.env.HOME ?? '/home/bun') + '/.local/share/ghc-proxy/config.json', 'utf8')); hostname = domainToASCII((config.accountRouting?.baseHostname ?? hostname).trim()).replace(/\.$/, '').toLowerCase(); } catch {} const response = await fetch('http://127.0.0.1:4141/health', { headers: { host: hostname + ':4141' } }); process.exit(response.ok ? 0 : 1)"

USER bun
ENTRYPOINT ["/entrypoint.sh"]
CMD ["start"]
