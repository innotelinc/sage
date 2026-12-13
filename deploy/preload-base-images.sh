#!/bin/sh
# Put the build's base image in this host's Docker daemon before Coolify builds.
#
# A build pulls `node:24-alpine` from Docker Hub. From an address Hub is
# rate-limiting, the build stops at the FROM line with `429 Too Many Requests`
# before it compiles anything, and the cause is the network, not this repository.
# The estate's pull-through registry already caches every image the estate builds
# from, so copy the image from there and Docker never asks Hub for it: an image in
# the daemon is used as it is, with no pull and no HEAD request.
#
#   deploy/preload-base-images.sh                     # node:24-alpine, this host
#   NODE_TAG=22-alpine deploy/preload-base-images.sh  # another tag
#   SAGE_BASE_REGISTRY=10.0.0.9:5000 deploy/preload-base-images.sh
#
# Needs skopeo (`apt-get install skopeo`, or run it on the Docker host). The
# registry is plain HTTP here, so TLS verification is off for that source only;
# the image that lands in the daemon is the ordinary name `node:<tag>`.
#
# The Dockerfile has no `# syntax` line, so this is the only image a build needs.
set -eu

registry="${SAGE_BASE_REGISTRY:-192.168.1.79:5000}"
tag="${NODE_TAG:-24-alpine}"

command -v skopeo >/dev/null 2>&1 || {
  echo "preload-base-images: skopeo is not installed (apt-get install skopeo)" >&2
  exit 1
}
docker info >/dev/null 2>&1 || {
  echo "preload-base-images: no Docker daemon here; run this on the host that builds" >&2
  exit 1
}

# The pull-through cache answers both names; try the namespaced one first.
copy() {
  skopeo copy --src-tls-verify=false "docker://$1" "docker-daemon:node:$tag" && return 0
  return 1
}

echo "preload-base-images: $registry node:$tag -> local daemon"
copy "$registry/library/node:$tag" || copy "$registry/node:$tag" || {
  echo "preload-base-images: the registry has no node:$tag under $registry" >&2
  exit 1
}

docker image inspect "node:$tag" >/dev/null
echo "preload-base-images: node:$tag is in the daemon; a build here uses it and asks Docker Hub for nothing"
