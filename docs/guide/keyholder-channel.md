# Open the key-holder channel

> The sealed store is not for production data yet: the `sealed` block stays out of a production `groundnote.json`
> until it is complete ([architecture.md §16.14](../architecture.md)). This guide is for a test instance with
> invented values.

The key-holder channel is the HTTPS listener a key holder dials to fetch its chains. It listens on a private
interface only, and the holder trusts the host by the pin of the channel's key, never by a certificate authority.

## Prerequisites

- An instance with the `sealed` block and a key directory (`GROUNDNOTE_KEY_DIR`, see the
  [security checklist](security.md)).
- A private address of the host that the holder's machine reaches: loopback, RFC 1918 (`10.…`, `172.16–31.…`,
  `192.168.…`), `100.64.0.0/10` or `fc00::/7`. Any other address is refused by the config.

## Steps

1. Write the channel's TLS key and certificate. The service only reads the key directory, so the CLI writes them:

   ```sh
   docker exec groundnote groundnote keyholder channel init
   ```

   It writes `channel/tls.key` and `channel/tls.crt` under the key directory (0700, files 0600) and prints the pin.
   An existing pair stays: a second run answers `sealed-channel-tls-exists`. Replace it only with `--force`, since
   a new key means a new pin on every holder.

2. Give the container a fixed address. The listener binds an address inside the container, and Docker's default
   network hands out a new one at a restart, so create a network of your own once (invented private ranges; take
   one that is free on your host):

   ```sh
   docker network create --subnet 172.30.0.0/24 groundnote-net
   ```

3. Name that address in `groundnote.json`, under the `sealed` block. It is the container's address, not the host's:
   inside the container the host's address does not exist, binding to it fails and the service does not start.

   ```json
   "channel": { "listen": { "host": "172.30.0.10", "port": 8443 } }
   ```

   Without Docker, `host` is the private address of the host itself, for example `10.0.0.2`.

4. Start the container on that network with that address, and publish the port **on the host's private address
   only**. Add these options to the `docker run` of the [Docker install](install-docker.md):

   ```sh
   docker run … --network groundnote-net --ip 172.30.0.10 -p 10.0.0.2:8443:8443 …
   ```

   Never publish it as `-p 8443:8443`: that publishes on every interface of the host and passes the host's firewall
   rules. The address check of the config sees only the container's address, not where the port is published, so
   this step is yours; the published address is part of the start parameters the integrity manifest covers.

   The log names the channel:

   ```text
   {"listen":"172.30.0.10:8443","spki_sha256":"<64 hex characters>",…,"event":"keyholder-channel-listening"}
   ```

5. Give the pin to the holder. Copy the 64 hex characters of `spki_sha256` from step 1 into the holder's file on
   its own machine, and compare them there with `groundnote doctor` on the host (step "Check"), read aloud or from
   a second screen: a pin taken over the network from the host proves nothing.

The channel holds at most 4 sockets per peer address, 16 per IPv6 /64 and 256 in all, and cuts a socket that
sends no request within 10 s; a holder needs two. Give each holder an address of its own: holders behind one
address share its 4.

## Expected output

`keyholder channel init` prints, in human form:

```text
wrote the channel's TLS key and certificate to /keys/channel
SPKI SHA-256 <64 hex characters> (the pin of every holder's file), valid to <date in UTC>; restart the service to open the channel
```

## Check

```sh
docker exec groundnote groundnote doctor
docker port groundnote
```

- `sealed-channel` is `ok` and names the container's address (`172.30.0.10:8443`) and the same pin. `fail` names its fix: `sealed-channel-tls-missing`
  (run step 1), `sealed-channel-tls-unreadable` (mode 0700 and 0600 of the service user), `sealed-channel-tls-expired`
  (step 1 with `--force` and a new pin on every holder).
- `docker port groundnote` shows `8443/tcp -> 10.0.0.2:8443`, never `0.0.0.0:8443` or `[::]:8443`.
- `sealed-holder-same-machine` and `sealed-holder-duplicate` warn once a holder has connected
  (`groundnote keyholder list` shows what the channel saw of each holder).

## Roll back

- Close the channel: remove `channel` from the `sealed` block and restart; nothing listens. Remove the `-p` of
  step 4; the network of step 2 can stay, or go with `docker network rm groundnote-net` once no container uses it.
- Replace the key: `groundnote keyholder channel init --force`, restart, and give every holder the new pin; a
  holder with the old pin refuses the host until then.
