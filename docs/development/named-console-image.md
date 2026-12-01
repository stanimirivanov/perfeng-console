# Build the named-user Console image

## TL;DR

- Build from a reviewed Console commit with the pinned Node and pnpm.
- The Linux AMD64 image contains the existing Console release archive and the
  pinned Node runtime. It runs under UID and GID 1000.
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
make console-image
(cd dist/oci && sha256sum -c SHA256SUMS)
```

Confirm architecture `amd64`, source revision and product archive SHA-256 in
`dist/oci/image.txt`. A changed product archive fails the build's checksum
validation. The hosted browser job uploads `console-linux-amd64-image` with
the image archive, its checksum and its local image identity.
After a reviewed publication, record the registry manifest digest separately
and give Environment that digest-addressed reference to pin.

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
