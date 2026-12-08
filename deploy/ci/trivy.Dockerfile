# The Trivy image the release workflow scans with (multi-arch index digest). Nothing is built from this file: it holds
# the pin where Dependabot reads it, so a Trivy release arrives as a pull request.
FROM aquasec/trivy:0.75.0@sha256:af6acf9a6b85dfe389a1941505c0ce9efef52a4719635e1a962f022a3d855daa
