# The Caddy image provision.sh runs (multi-arch index digest), and deploy/test/caddy.sh tests. Nothing is built from
# this file: it holds the pin where Dependabot reads it, so a Caddy release arrives as a pull request. A merged bump
# reaches the VPS when provision.sh runs again (README, Provisioning the VPS).
FROM caddy:2.11.7-alpine@sha256:d8542f48d34a9cf4e4c11a478865229840e87e4c96ea3f439101f31a5d35f75f
