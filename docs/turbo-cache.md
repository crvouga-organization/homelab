# Share Turborepo builds across workers

Use this for deterministic, expensive builds in trusted checkouts. A fleet
operator runs one temporary cache per project on a trusted machine. No
service is installed. Stopping it discards the artifacts. The cache never
reads a checkout or the fleet state bucket.

## Start a cache

Pick a unique lowercase slug per project and compatibility boundary (for
example, `demo-linux-arm64`). Use a separate port, two independent random
bearer tokens and a separate random Turbo signing key for each. Generate
each from at least 32 random bytes encoded as hex. Never reuse keys.

Store a JSON object with string fields `reader` and `writer` in the cache
host's secret provider under `turbo-cache` with the project suffix. For
`demo-linux-arm64`, the file or sops key is `turbo-cache-demo-linux-arm64`,
the environment name is `HOMELAB_SECRET_TURBO_CACHE_DEMO_LINUX_ARM64`.
For Vault, set `secrets.locations.turbo-cache` in the fleet configuration
to a private path and field. The field gets `_DEMO_LINUX_ARM64` appended.
Only the cache host should have access to the combined secret.

From the fleet project, preview and then run in the foreground.

```sh
homelab cache --project demo-linux-arm64
homelab cache --project demo-linux-arm64 --port 9080 --mib 256 --apply --yes
```

The listener is IPv4 loopback only. On each worker, forward a loopback
port over an authenticated SSH connection to the cache host. Verify the
host key and use a dedicated account restricted to forwarding this port.
Keep the tunnel open during builds.

```sh
ssh -N -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=yes \
  -L 127.0.0.1:9080:127.0.0.1:9080 "$CACHE_HOST"
```

## Opt in from a trusted checkout

Merge this block into the project's root `turbo.json`. The team ID is
`team_` followed by the exact project slug.

```json
{
  "remoteCache": {
    "teamId": "team_demo-linux-arm64",
    "signature": true,
    "timeout": 2,
    "uploadTimeout": 5
  }
}
```

Inject `TURBO_TOKEN` and `TURBO_REMOTE_CACHE_SIGNATURE_KEY` through the
build environment's secret store. Supply the writer token only to a
trusted publisher running reviewed code. Other trusted workers receive
the reader token. Both use the same signing key, which Turbo uses to
authenticate artifacts before restoring them. The server checks access
and requires a tag but never holds the signing key. Keep all credentials
away from untrusted code, forks and shared accounts. A checkout can change
the destination or read the environment. Never print secrets or include
them in outputs or logs, which Turbo also caches.

With the project's pinned Turbo on PATH, use the first command on the
publisher and the second on readers. These commands use only remote
artifacts so a local hit cannot mask a miss.

```sh
TURBO_API=http://127.0.0.1:9080 turbo run build --cache=remote:rw
TURBO_API=http://127.0.0.1:9080 turbo run build --cache=remote:r
```

Declare all inputs, outputs and environment dependencies. Include toolchain,
OS and architecture in the hash when they affect results, or isolate them
in separate projects. Keep tasks with side effects and required uncached
checks uncached. Use the ordinary build without remote caching for
untrusted checkouts.

## Limits and verification

The server implements the Turbo v8 single-artifact protocol. It retains
up to 4096 entries and 256 MiB of payload by default (1–4096 MiB with
`--mib`). It evicts the least recently used entry first. Metadata and
in-flight transfers take additional memory. At most two uploads are
processed at once, each up to 32 MiB. The first write wins until eviction.
Restart with new credentials to revoke access and clear the cache.

Run `bun test features/cli -t remote-only` in the development checkout.
The pinned Turbo client builds in fresh directories, measures actual task
executions, transfers and output contents, and reports elapsed time
separately. A warm reader must execute zero tasks and upload nothing.
Changed inputs, a wrong signing key and a stopped listener must each run
the task once and produce correct output. Loopback timing excludes SSH
and network costs. Small tasks may cost less to run than to transfer.
