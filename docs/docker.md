# Docker

The image holds the `langonrock` binary and keeps its data in `/data`. Build it
from a checkout with `docker build --tag langonrock .`, or use
`ghcr.io/langonrock/langonrock`.

## Give an agent a database

```sh
claude mcp add langonrock -- docker run -i --rm \
  --mount type=volume,src=langonrock,dst=/data \
  ghcr.io/langonrock/langonrock mcp 'okf:///data?tenant=default'
```

The first write creates the database. The `langonrock` volume keeps it between
sessions.

## Import a folder

```sh
docker run --rm \
  --mount type=volume,src=langonrock,dst=/data \
  --mount type=bind,src="$PWD/sources/acme",dst=/sources,readonly \
  ghcr.io/langonrock/langonrock import /sources --tenant acme
```

## Run a server

The server refuses an address past loopback without TLS, and a published port
needs such an address. Give the container a certificate that its user, uid
10001, can read:

```sh
docker run --rm --mount type=volume,src=langonrock,dst=/data \
  ghcr.io/langonrock/langonrock token --tenant acme --write

docker run --publish 7777:7777 \
  --mount type=volume,src=langonrock,dst=/data \
  --mount type=bind,src=/etc/langonrock,dst=/certs,readonly \
  ghcr.io/langonrock/langonrock serve --host 0.0.0.0 --port 7777 \
  --tls-cert /certs/fullchain.pem --tls-key /certs/privkey.pem
```

Clients connect with `langonrock://:TOKEN@knowledge.example.com/acme`.
