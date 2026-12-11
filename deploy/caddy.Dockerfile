# The Caddy image provision.sh runs (multi-arch index digest), and deploy/test/caddy.sh tests. Nothing is built from
# this file: it holds the pin where Dependabot reads it, so a Caddy release arrives as a pull request. A merged bump
# reaches the VPS when provision.sh runs again (README, Provisioning the VPS).
FROM caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
