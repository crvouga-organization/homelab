#!/bin/sh
# Packs the commit at HEAD as the release artifact workers install:
#   homelab-<version>.tar.gz   every tracked file under homelab-<version>/,
#                              with package.json stamped with the version, the
#                              commit (gitHead) and its date (gitCommittedAt);
#   SHA256SUMS                 its digest, the one the attestation covers.
# The same commit and version always give the same bytes: names are sorted,
# owners are 0 and every time is the commit's.
#
#   sh bootstrap/release-pack.sh <version> <out-dir>   (prints the tarball name)
set -eu
version=${1:?version}
out=${2:?output directory}
case $version in
  *[!0-9.]* | '' | .* | *. | *..*) echo "Not a release version: $version" >&2; exit 2 ;;
esac
name="homelab-$version"
commit=$(git rev-parse HEAD)
committed=$(git log -1 --format=%cs HEAD)
epoch=$(git log -1 --format=%ct HEAD)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
git archive --format=tar --prefix="$name/" HEAD | tar -x -C "$stage"
VERSION=$version COMMIT=$commit COMMITTED=$committed FILE="$stage/$name/package.json" bun -e '
  const file = process.env.FILE;
  const json = JSON.parse(await Bun.file(file).text());
  json.version = process.env.VERSION;
  json.gitHead = process.env.COMMIT;
  json.gitCommittedAt = process.env.COMMITTED;
  await Bun.write(file, JSON.stringify(json, null, 2) + "\n");
'
mkdir -p "$out"
tar --sort=name --mtime="@$epoch" --owner=0 --group=0 --numeric-owner \
  --format=gnu -C "$stage" -cf - "$name" | gzip -9n > "$out/$name.tar.gz"
(cd "$out" && sha256sum "$name.tar.gz" > SHA256SUMS)
echo "$name.tar.gz"
