# Releasing

`.github/workflows/release.yml` publishes the package to npm when a maintainer pushes a
tag `v<version>`. The workflow has two jobs:

- `verify` runs the type check, lint, the format check, the tests, the docs check and the
  package check on the tagged commit. It also checks that the tag, `package.json` and
  `src/version.ts` give the same version.
- `publish` starts only after `verify` passes. It runs in the protected environment
  `npm-publish`, so a maintainer must approve it. It publishes with npm provenance.

## Before the first release

Do these steps one time, before the tag `v1.0.0`.

- [ ] Replace the placeholder `REPLACE-WITH-CONDUCT-ADDRESS` in `CODE_OF_CONDUCT.md` with
      the e-mail address for conduct reports.
- [ ] Make GitHub Actions work for the repository. The jobs do not start while the account
      has a billing problem.
- [ ] Make the repository public. npm provenance needs a public repository.
- [ ] In the repository settings, add the environment `npm-publish`, with the maintainers
      as required reviewers.
- [ ] On npmjs.com, use the company account. Give the publish right for the package
      `honeyguide` to the maintainers.
- [ ] Set up trusted publishing on npmjs.com for the workflow `release.yml`, the
      repository `AccessibilityChecker-org/honeyguide` and the environment `npm-publish`.
      If npm offers this setting only for a package that exists, add an npm token as the
      repository secret `NPM_TOKEN` for the first release. After the first release, set up
      trusted publishing and delete the secret.

`package.json` already has the version `1.0.0`, and `CHANGELOG.md` has the section for
`1.0.0`. So the first release needs no version change. Go to step 4 of the next list.

## Each release

1. Choose the version with [Semantic Versioning](https://semver.org). A change of a public
   type, a CLI exit code or the supported Node versions is a major version.
2. On a branch from `main`, run `npm version <version> --no-git-tag-version`. Then run
   `node scripts/sync-version.mjs`, so `src/version.ts` gets the same version.
3. In `CHANGELOG.md`, move the entries of `## Unreleased` to a new section
   `## <version>`. Open a pull request, and merge it when its checks pass.
4. On the merged commit of `main`, make the tag and push it:

   ```bash
   git switch main && git pull
   git tag -s v<version> -m "v<version>"
   git push origin v<version>
   ```

5. In the Actions tab, open the run of `Release`. When `verify` passes, approve the
   `npm-publish` environment.
6. Check the result: the npm page of `honeyguide` shows the version and the provenance,
   and `npx honeyguide@<version> www.gov.uk` gives a report.

When `verify` fails, the package is not published. Delete the tag
(`git push origin :refs/tags/v<version>`), correct the fault on `main`, and start again at
step 4.
