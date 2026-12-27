# Releasing

1. Set `version` in `package.json`, and date the entry in `CHANGELOG.md`.
2. Merge that change with green checks.
3. Tag the merge commit `v<version>` and push the tag.

The `release` workflow builds and smoke-tests six binaries. If all of them pass,
it publishes a GitHub release with the binaries, both npm tarballs, and their
checksums. Then it publishes to npm, to `ghcr.io`, and to the MCP registry.

If a build fails, nothing is published. Fix the cause, delete the tag, and tag
the new commit.

## One-time setup

These steps need an owner, and each one happens once.

### npm

npm accepts a workflow without a stored token, but only for a package that
exists. Publish the first version by hand, with an account that has two-factor
authentication:

```sh
npm login
gh release download v0.3.0 --repo langonrock/langonrock --pattern '*.tgz'
npm publish ./langonrock-client-0.3.0.tgz --access public
npm publish ./langonrock-0.3.0.tgz --access public
```

Do the rest on the day of the next release, because npm drops a trusted publisher
that does not publish within two days. Open the settings of each package on
npmjs.com. Add a trusted publisher with organization `langonrock`, repository
`langonrock`, and workflow `release.yml`. Then tell the workflow that it can
publish:

```sh
gh variable set NPM_TRUSTED_PUBLISHING --body true --repo langonrock/langonrock
```

### Container image

GitHub creates the first image as private. Open the `langonrock` package in the
organization, select **Package settings**, and change its visibility to public.
Then rerun the failed `registry` job of that release. The MCP registry only
accepts an image that anyone can pull.
