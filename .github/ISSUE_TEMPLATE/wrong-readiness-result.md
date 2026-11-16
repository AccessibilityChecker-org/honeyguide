---
name: Wrong readiness result
about: A readiness check gave a wrong status, a wrong score or wrong guidance for a site
labels: bug, results
---

## URL

The URL that you scanned. Use a public site, so that a maintainer can scan it too.

## Check

The id of the check with the wrong result, for example `sitemap`. Write "score" or
"tier" if the fault is not in one check.

## Expected and actual result

What does the report say? What is true for the site? Give the fact that shows it, for
example a `curl -i` of the page or the file that the check reads.

## JSON report

Run `npx honeyguide <url> --json > report.json` and attach the file, or paste the entry of
the check from `checks`. The report quotes text of the site. Remove what you do not
want to publish.

```json

```

## Environment

The version of honeyguide (`version` in the report is the report format, so give the
package version), the version of Node, and the country or network of the scan if the
site redirects by location.
