# How to add a check

This guide shows the steps for a new readiness check, for example `sitemap`. For a DOM
rule, see "Adding a rule" in [CONTRIBUTING.md](../CONTRIBUTING.md).

Read [ARCHITECTURE.md](./ARCHITECTURE.md) first. It shows where the code is.

## Before you start

1. Run `npm ci`, then `npm run check`. The command must pass before you change code.
2. Find evidence that the check is about real agent behavior. In the pull request, say
   what an agent does differently when the check fails.
3. Decide the bucket of the check:
   - `core`: each public site needs it. The core weights must sum to 75, so a new core
     check needs a lower weight on another core check.
   - `extended`: the check is about a surface that is specific to agents. A check that
     does not apply to a site must return `na`.

A standard that is too new to require is not a check. It is one entry in
`src/readiness/emerging.ts`.

## Where the parts of a check are

A check has one folder, `src/readiness/checks/<id>/`. The name of the folder is the id of
the check.

| Part                    | File                                                                                                                                                                                                  |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The definition          | `check.ts` in the folder                                                                                                                                                                              |
| The guidance            | `guidance.ts` in the folder                                                                                                                                                                           |
| The tests               | `check.test.ts` in the folder                                                                                                                                                                         |
| The fixtures            | `test/support/fixtures.ts`, when the tests serve long documents                                                                                                                                       |
| The audience            | `audiences` in the definition                                                                                                                                                                         |
| The entry in the lists  | The id in `CheckId` in `src/readiness/report.ts`, and one import and one entry each in `CHECK_DEFINITIONS` in `src/readiness/checks/registry.ts` and `GUIDANCE` in `src/readiness/checks/guidance.ts` |
| A document to fetch     | `RESOURCE_PATHS` in `src/readiness/scan-types.ts`, and `RESOURCE_KINDS` in `src/readiness/context.ts`                                                                                                 |
| The description in docs | The check table in `docs/readiness.md`, and `docs/requests.md`                                                                                                                                        |

`src/readiness/checks/openapi-spec/` has each file. A helper that two or more checks use is in `src/readiness/checks/shared.ts`.

The categories are `discovery`, `content`, `security`, `machine-content`, `protocols` and
`commerce`. The definition gives the category of the check.

## Steps

### 1. Write a test that fails

Write the test first, in `src/readiness/checks/my-check/check.test.ts`. `scanRoutes` in
`test/support/readiness.ts` scans a site that exists only as a table of routes, so the
test sends no real request:

```ts
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';

import { checksById, scanRoutes } from '../../../../test/support/readiness.js';

const HOME = `<html lang="en"><body><h1>Example</h1><p>${'Text. '.repeat(120)}</p></body></html>`;

describe('readiness: my-check', () => {
  it('fails when the document is missing', async () => {
    const report = await scanRoutes(
      'https://example.test',
      { '/': { headers: { 'content-type': 'text/html' }, chunks: [HOME] } },
      { uaProbes: false },
    );
    assert.equal(checksById(report)['my-check']?.status, 'fail');
  });
});
```

Write one test for each status that the check can return: `pass`, `fail`, `partial` if
the check uses it, and `na` if the check does not apply to each site. Run the test and
make sure that it fails.

### 2. Fetch a new document, if the check needs one

If the check reads a document that the scanner does not fetch yet, add one line to
`RESOURCE_PATHS` in `src/readiness/scan-types.ts`:

```ts
export const RESOURCE_PATHS = {
  // ...
  myDocument: '/.well-known/my-document.json',
} as const;
```

Then do these steps:

1. Give the kind of the document in `RESOURCE_KINDS` in `src/readiness/context.ts`:
   `text`, `json`, `html` or `openapi`. The kind sets the size limit of the response. The
   type check fails without this entry.
2. Add the path to the list in [requests.md](./requests.md).
3. If the request estimate changes, change `ESTIMATED_REQUESTS` in `src/cli/main.ts`. A
   test compares that number with the README, `docs/readiness.md` and
   `docs/requests.md`.

The check reads the response from `context.resources.myDocument`.

Code that sends a request of its own uses `context.http`. Do not call `fetch` directly.
Only that client applies the URL policy, the size limits and the scan budget.

### 3. Write the check

Write the function and the definition in `src/readiness/checks/my-check/check.ts`. The
function gets the scan context and returns a status and an evidence string:

```ts
import type { CheckDefinition, CheckResult, ScanContext } from '../../scan-types.js';
import { describeStatus } from '../../analysis/responses.js';

function myCheck(context: ScanContext): CheckResult {
  const { myDocument: response } = context.resources;
  if (response.ok) {
    return { status: 'pass', evidence: `my-document.json present (${response.body.length} chars)` };
  }
  return { status: 'fail', evidence: `no my-document.json (${describeStatus(response)})` };
}
```

Export the definition at the end of the file:

```ts
export const myCheckCheck: CheckDefinition<'my-check'> = {
  id: 'my-check',
  name: 'My document',
  category: 'machine-content',
  bucket: 'extended',
  weight: 1,
  audiences: ['api_tool_readiness'],
  remediation: 'Publish /.well-known/my-document.json with ...',
  run: myCheck,
};
```

Then add the id to `CheckId` in `src/readiness/report.ts`, and the definition to
`CHECK_DEFINITIONS` in `src/readiness/checks/registry.ts`. Both lists use the position
that the check must have in the report.

Rules for the result:

- The evidence string says what the scanner saw, with the numbers. Do not write "HTTP
  200" for a result that is a failure.
- A check that does not apply returns `na`, and its evidence says what the scanner did
  not detect.
- The scanner marks a check as unmeasured when the check read a response that the
  scanner could not get, for example after the deadline. The check does not handle that
  case.
- `remediation` is one sentence that a site owner can copy into a ticket.

### 4. Write the guidance

Export the entry from `src/readiness/checks/my-check/guidance.ts`, with the type
`GuidanceEntry`. Then add it to `GUIDANCE` in `src/readiness/checks/guidance.ts`, with the
id of the check as the key. The type check fails without that line. The entry has:

- `problem`: one sentence that names the fault.
- `standards`: the published specifications that the check measures against.
- `meaning`: a short paragraph that says why the fault is a problem for an agent.
- `steps`: two or more correction steps, in order.
- `good`, `bad` and `docs`, where they help.

### 5. Assign an audience

Give one or more audience keys in `audiences` of the definition. `AUDIENCES` in
`src/readiness/scoring/profiles.ts` has the keys. A check with an empty list counts in the
full score and in no audience sub-score.

### 6. Update the tests that list each check

Run `npm test`. A new check makes these tests fail, and each one needs a change:

- `test/integration/cli.test.ts` and `test/properties/evidence.test.ts` assert the
  number of checks in a report.
- `test/unit/readiness.test.ts` asserts that each folder in `src/readiness/checks/` is in
  the registry.
- `test/unit/guidance.test.ts` asserts that each check has guidance. It also lists the
  checks that are part of no audience, and has a digest of each guidance entry. The
  failure message shows the digest of the new entry.
- `test/unit/readiness.test.ts` asserts that the core weights sum to 75. It also has a
  test with the ids that pass for the fixture `GOOD_ROUTES`. If your check must pass for
  a site of good quality, add a route to `GOOD_ROUTES` in `test/support/fixtures.ts`, and
  add the id to that list.
- A check that sends a new request changes the scores in the tests with a small request
  budget, in `test/unit/options.test.ts`. Look at each new score before you change an
  expected value.
- `test/unit/readiness.test.ts` also has a digest of the scoring. A new check changes the
  scoring, so increase `SCORING_VERSION` in `src/readiness/scoring/version.ts`, add the
  new digest to the test, and name the new version in the CHANGELOG line.
- `test/integration/site-list-replay.test.ts` compares a scan of the recorded sites with
  `test/fixtures/site-list/expected.json`. Run `npm run replay:sites` and look at each
  difference. When each difference is right, save the results with
  `npm run replay:sites -- --update`.

### 7. Update the docs

- Add a row to the core table or the extended table in
  [readiness.md](./readiness.md).
- Change the number of checks where the docs give it: the README, `docs/ARCHITECTURE.md`,
  `docs/comparison.md` and `CHANGELOG.md`.
- Add a line to `CHANGELOG.md` under a `## Unreleased` heading above the latest version.
  If the heading is not there, add it.

### 8. Run the checks

```bash
npm run check
npm run build
node bin/honeyguide.js <a real site> --json
```

Scan one real site that must pass the check and one that must fail it. Compare each
result with the site (for example with `curl -i`), and give both results in the pull
request.

## Checklist for the pull request

- [ ] Evidence of the agent behavior that the check is about
- [ ] A test for each status that the check can return, and each test failed first
- [ ] A `GUIDANCE` entry
- [ ] The check table in `docs/readiness.md`, and `docs/requests.md` for a new request
- [ ] The result for two real sites
- [ ] `npm run check` passes
