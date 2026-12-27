FROM oven/bun:1.4.2-debian AS build
RUN apt-get update \
  && apt-get install -y --no-install-recommends gcc libc6-dev \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY . .
RUN bun run build

FROM debian:stable-slim
LABEL org.opencontainers.image.source="https://github.com/langonrock/langonrock" \
  org.opencontainers.image.description="A document database for what your agents know" \
  org.opencontainers.image.licenses="MIT" \
  io.modelcontextprotocol.server.name="io.github.langonrock/langonrock"
RUN useradd --system --uid 10001 langonrock && install -d -o langonrock /data
COPY --from=build /src/dist/langonrock /usr/local/bin/langonrock
ENV LANGONROCK_DATA=/data
USER langonrock
VOLUME /data
ENTRYPOINT ["langonrock"]
CMD ["--help"]
