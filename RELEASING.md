# Releases

GitHub Actions runs the tests before publishing. Pushes to `main` create a patch release, publish to npm, and create a GitHub release.

The first release uses the version in `package.json`. Later releases increment the published patch version.

## Initial npm setup

1. Sign in with `npm login` and publish the first version with `npm publish --access public`.
2. Configure npm trusted publishing for `@giladbarnea/pi-keep-cache-warm`:
   - GitHub owner: `giladbarnea`
   - Repository: `pi-keep-cache-warm`
   - Workflow: `publish.yml`
   - Allow direct publishing with `npm publish`.
3. Merge the Publish workflow within two days, before npm expires an unused trusted publisher. Later pushes publish automatically.

## If Publish fails after the release commit

If npm refuses the upload, for example because trust expired or was removed, GitHub has a release commit and tag that npm lacks, and later Publish runs fail. Re-running the job can't recover: main has moved past its tested commit. A new dispatch can't either: Tests doesn't run on the `[skip ci]` release commit. Publish that tag by hand with `npm publish --access public` from a checkout of it, create its GitHub release, then fix trust. If a trust entry exists but expired or was mistyped, remove it first with `npm trust list` and `npm trust revoke`. Push to `main` within two days of setting trust, before npm expires an unused trusted publisher.

Trusted publishing uses GitHub OIDC. No npm token belongs in this repository.
