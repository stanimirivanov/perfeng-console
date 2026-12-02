# Build the named-user Console image

## TL;DR

- Build from a reviewed Console commit with the pinned Node and pnpm.
- The Linux AMD64 image contains the existing Console release archive and the
  pinned Node runtime. It runs under UID and GID 1000.
- Dispatch the publisher from main with the reviewed source SHA. After
  publication, give Environment the independently verified manifest digest.
- Test the exact artifact with the pinned Service-authorized Run evidence
  contract. Live qualification follows Control Plane issue #384.

## Build and verify the candidate

Use the reviewed, clean Console checkout. Run the normal frozen install and
product tests first. The image build reads one product release archive. The
build context excludes source code, local configuration and credential files.

```bash
make bootstrap
make verify
make browser-test
make supply-chain
make console-image
(cd dist/oci && sha256sum -c SHA256SUMS)
```

Confirm architecture `amd64`, source revision and product archive SHA-256 in
`dist/oci/image.txt`. A changed product archive fails the build's checksum
validation. The hosted browser job uploads `console-linux-amd64-image` with
the image archive, its checksum and its local image identity.

## Publish a reviewed candidate

Confirm the selected source SHA and its Console quality evidence. After the
publisher is reviewed and merged, run **Build and optionally publish Console
image** in GitHub Actions on `main`. Enter the full reviewed commit SHA as
`source_sha` and leave `publish` unchecked. The workflow checks the commit's
ancestry against the main revision captured at dispatch. It runs
`make supply-chain` on the selected commit's frozen dependency graph before
building the image with `make console-image`. It records the source tree,
checksums and image config digest. Review that build and approve the exact
source before dispatching again with the same `source_sha` and `publish` checked.

The publish job uses the verified build artifact and pushes a Linux AMD64
candidate tagged `sha-<source_sha>-<run_id>-<attempt>` to
`ghcr.io/stanimirivanov/perfeng-console`. It checks the registry manifest
against the saved image config and pulls the manifest by digest to verify
the image metadata. Use `console-image-receipt.json` from the successful
run to identify the digest-addressed reference. If a candidate push succeeds
but verification fails, resolve the failure before issuing a new dispatch.

On a fresh Docker host with package read access, download the receipt and
independently pull and inspect its reference:

```bash
reference="$(jq -er .reference console-image-receipt.json)"
docker image pull --platform linux/amd64 "$reference"
docker buildx imagetools inspect --raw "$reference" | jq -er .config.digest
docker image inspect "$reference" |
  jq '.[0] | {Os, Architecture, user: .Config.User, labels: .Config.Labels}'
```

Match the pulled manifest digest, config digest, Linux AMD64 platform,
`1000:1000` user, OCI source URL, source SHA and product archive SHA-256 to
the receipt. Give Environment the verified digest reference and the
Actions run URL to accompany its Deployment Lock.

The reviewed functional baseline for the first Environment #439 candidate is
the PR #168 merge commit `d8dc55bab81f9281424d259fcdc65545ee753d0f`. Its tree
`338a6904ea3ded073a66a6de7dbab3e366628127` matches the reviewed head
`3bd45eec7540cb7a33b539153c410283662f6121`.
[Console PR #168 merge commit](https://github.com/stanimirivanov/perfeng-console/commit/d8dc55bab81f9281424d259fcdc65545ee753d0f)

Select a reviewed descendant on `main` that includes the `ws@8.23.1` lock
update for the first dispatch. The functional baseline resolves `ws@8.22.1`,
which fails the Console, Effect Node and Effect code-generation audits for
GHSA-37g9-w4hg-h9qr. With `ws@8.23.1`, frozen script-disabled installation and
the high-severity audit gate pass for all three graphs. The code-generation
fixture reproduced the original oracle output and nine expected generator
failures. The dated qualification receipts retain their original inputs and results.
[GitHub advisory GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)

Pinned pnpm selected `ws@8.23.1` within the `^8.22.1` range declared by
`@effect/platform-node-shared`. npm published it on `2026-11-27T18:19:04.388Z`,
which meets the 1440-minute release-age floor. It is MIT-licensed, supports
Node `>=10.0.0` and declares
optional `bufferutil` `^4.0.1` and `utf-8-validate` `>=5.0.2` peers. The lockfile
integrity matches the npm manifest and tarball SHA-512.
[npm package metadata](https://registry.npmjs.org/ws/8.23.1)

Use the qualified Control Plane #384 image
`ghcr.io/stanimirivanov/perfeng-control-plane@sha256:2eecee71078c1071eefcc48288f242701062dff5ed2c06b2d94548348c8a7bc7`
as the provider pin for that handoff. [Control Plane #384 qualification receipt](https://github.com/stanimirivanov/perfeng-control-plane/issues/384#issuecomment-7329989515)

## Runtime inputs

Enable the named profile explicitly. The Console listens on HTTPS port 4310 in
the container. Provide its TLS certificate and private key at the default
entry-point paths `/run/perfeng-secrets/tls.crt` and
`/run/perfeng-secrets/tls.key` or pass alternate paths as container arguments.
Environment owns the Service, Gateway route, hostnames, and trust configuration.

| Input | Meaning |
|:--|:--|
| `PERFENG_CONSOLE_PROFILE` | Select `named` for the shared-user profile. |
| `PERFENG_CONSOLE_ORIGIN` | Exact browser HTTPS origin, including the port when the origin uses one. |
| `PERFENG_ISSUER` | Exact trusted Keycloak issuer, including `/realms/<realm>`, reachable from the browser and the Console. |
| `PERFENG_ISSUER_CA_FILE` | Absolute path to the issuer CA bundle. |
| `PERFENG_LOGIN_KEY_FILE` | Absolute path to the protected login client key. |
| `PERFENG_DELEGATE_KEY_FILE` | Absolute path to the separate protected delegation client key. |
| `PERFENG_UPSTREAM_ORIGIN` | Fixed private Control Plane HTTPS origin. |
| `PERFENG_UPSTREAM_CA_FILE` | Absolute path to the Control Plane CA bundle. |

Use trusted HTTPS to Console. Keep the externally selected Host header intact
at the Gateway. Register `<Console origin>/console/auth/callback` for the
`perfeng-console-login` client. The reviewed trust profile uses separate signed
assertions for that client and `perfeng-console-delegate`, with delegation
restricted to the `perfeng-control-plane` audience. The issuer needs to be
reachable over trusted HTTPS by both the browser and the Console.
See the [login protocol](login-protocol.md) and
[delegated exchange contract](delegated-exchange.md) for the claim profiles.

Supply key material exclusively at runtime from Environment's
approved handoff. Mount individual files read-only with Kubernetes Secret
`subPath` mounts in `/run/perfeng-secrets`. Use root-owned files with mode
`0440` and a group matching the workload's supplemental `fsGroup`, or
UID 1000 files with mode `0400` or `0600`. Keep parent directories writable
only by their owner and use regular files without symbolic or hard links.
Restart the Pod after changing a Secret mounted with `subPath`.
The local pairing path remains available through the standalone archive.

The fixture contract pins [Contracts bundle 0.30.0 and Run API 0.7.0](https://github.com/stanimirivanov/perfeng-contracts/blob/22d2638d4983abafe845d63a228e523bd30d2e00/docs/run-evidence-reads.md).
The archive isolation test starts the named profile with private regular files.
The file-policy fixture exercises matching and mismatched supplemental groups.
Kubernetes `subPath` mount behavior requires qualification in the environment. Qualify trusted Keycloak sign-in, a real machine-created Run and
original report access on the selected disposable environment after the exact
Control Plane digest is available. Record the observed contract pins and
access decisions alongside the published image digest.

[Control Plane #384](https://github.com/stanimirivanov/perfeng-control-plane/issues/384) ·
[Environment #439](https://github.com/stanimirivanov/perfeng-environment/issues/439)
