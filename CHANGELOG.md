# Changelog

## v0.1.0-preview.1

- The server push API now resolves `GET /v1/messages/{message_id}` from the ID returned by POST, including requests accepted by older installations. A new single-device send uses the same ID in its worker log.
- This first tagged preview includes Safe Boot, console OIDC sign-in, direct push and device-aware segments.
- The release pilot exercises an in-place upgrade from commit `5df6d99` and reconciles a synthetic SMTP campaign against a local receiver and the worker log.

### Pin an installation

This preview is distributed as source. With Docker and Compose installed:

```sh
git clone --depth 1 --branch v0.1.0-preview.1 https://github.com/NudgeOn/nudgeon-platform.git
cd nudgeon-platform
NUDGEON_VERSION=0.1.0-preview.1 NUDGEON_RELEASE_IMAGE_VERSION='' ./nudgeon up
```

Safe Boot builds the Platform services from the checked-out source. You can also extract the matching GitHub source archive and run the same command from its root.

### Release procedure

Update this changelog in a pull request targeting main. Merge after CI and the release pilot pass. Tag the merged commit with a new version. Verify installation from the tagged public source archive before publishing the matching GitHub release. When distributing prebuilt images, also verify their anonymous availability for each supported architecture. Preserve published tags and use a new version for subsequent fixes.
