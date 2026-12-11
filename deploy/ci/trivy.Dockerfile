# The Trivy image the release workflow scans with (multi-arch index digest). Nothing is built from this file: it holds
# the pin where Dependabot reads it, so a Trivy release arrives as a pull request.
FROM aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36
