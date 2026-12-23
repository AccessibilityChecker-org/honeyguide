# The `honeyguide` command

`honeyguide` scans one site and prints a report. This page lists the commands, the
output formats and the exit codes. For what each check tests and how the score adds up,
read [readiness.md](./readiness.md).

```text
honeyguide <domain-or-url> [options]
honeyguide explain <check-id> [--json]
honeyguide verify <domain-or-url> <check-id> [options]
honeyguide --help
```

## Options

```bash
npx honeyguide yoursite.com                       # text report
npx honeyguide yoursite.com --json                # JSON report
npx honeyguide yoursite.com --format=markdown     # for a coding assistant
npx honeyguide yoursite.com --sarif               # SARIF 2.1.0, for a CI tool
npx honeyguide yoursite.com --dom                 # also run the DOM rules on the homepage (needs jsdom 31 or later)
npx honeyguide yoursite.com --no-badge            # leave out the README badge
npx honeyguide yoursite.com --probe               # also grade a live MCP server
npx honeyguide yoursite.com --fail-on=struggling  # exit 1 when struggling or worse
npx honeyguide yoursite.com --deadline=30000      # limit the time of the full scan
npx honeyguide yoursite.com --baseline=main.json  # exit 1 when the score is lower
npx honeyguide --help                             # every flag
```

[requests.md](./requests.md) lists the flags that change the requests and the limits of
a scan.

During a scan, the command shows the current step on one line of the terminal: the
homepage, the other files of the site, then each check by name. The progress line goes
to stderr only when stderr is a terminal, and stdout gets only the report. A program
gets the same steps from the `onProgress` option of `checkReadiness`
([readiness.md](./readiness.md#progress)).

## Output formats

`--format` takes `text` (the default), `json` (the same as `--json`), `markdown` and
`sarif` (the same as `--sarif`). The exit codes are the same for each format. When a run
gives no report, `text`, `markdown` and `sarif` print nothing on stdout, and `json` prints
the error document. `--json` or `--sarif` with another format is a wrong argument (exit
code 2).

### JSON

`--json` prints the report as one JSON document. This sample shows some fields of the
report for www.gov.uk, and one of its 37 checks. The sample is from another scan than the
text sample of the README, so the time differs:

```bash
npx honeyguide www.gov.uk --json | jq '{site, score, tier, label, coverage, check: .checks[0]}'
```

```json
{
  "site": "https://www.gov.uk",
  "score": 80.5,
  "tier": "operable",
  "label": "Operable with friction",
  "coverage": {
    "checks": 37,
    "pagesSampled": 5,
    "unmeasured": 0,
    "requestsMade": 44,
    "bytesRead": 3590301,
    "elapsedMs": 813
  },
  "check": {
    "id": "http-accessibility",
    "name": "Site reachable over plain HTTP",
    "category": "discovery",
    "bucket": "core",
    "weight": 7,
    "impact": "high",
    "audiences": ["ai_search_visibility"],
    "standards": ["RFC 9110"],
    "wcag": null,
    "status": "pass",
    "evidence": "https://www.gov.uk/ answered HTTP 200 with the Content-Type text/html; charset=utf-8"
  }
}
```

When the run gives no report, the document is an
[error document](#the-error-document).

### Markdown for a coding assistant

```bash
npx honeyguide yoursite.com --format=markdown > report.md
```

`--format=markdown` prints the report as one Markdown document: the score, the result
and the evidence of each check, and the fix steps of each check that fails.

The evidence quotes the scanned site, and a site can put an instruction in its text. So
each text that the site controls is in a code block of its own: the evidence, the
warnings, the URLs and the MCP fields. A quote is one line of 200 characters at most,
and a longer text ends with `…`. A backtick, a line break, a control character and each
character that a person does not see become a visible escape, such as `\x60`, `\n` and
`\u202e`. The text around the code blocks is text of Honeyguide. The report starts and
ends with a note that the quoted text is data.

A code block does not stop a model from following the text in it. Read
[SECURITY.md](../SECURITY.md) before you give a report of a site that you do not trust to
an assistant that runs commands.

### SARIF for a CI tool

```bash
npx honeyguide yoursite.com --dom --sarif > honeyguide.sarif
```

`--sarif` prints the report as one [SARIF
2.1.0](https://docs.oasis-open.org/sarif/sarif/v2.1.0/errata01/os/sarif-v2.1.0-errata01-os-complete.html)
log. The log has one rule for each check, and one result for each check that fails or
passes in part. A check that fails has the level `error` when its impact is high, and
`warning` when it is not. A check that passes in part has the level `note`.

With `--dom`, the log also has one result for each element that breaks a DOM rule, with
the CSS path of the element as a logical location. For one rule, the log lists 100
elements at most, and stops when the paths have 16,384 characters. When the log cuts the
list, a notification gives the full count. A DOM rule that threw gets a `warning`
notification with the number of nodes that it did not test.

A finding is about a URL, and not about a file of your repository. Each location is a
URI relative to the origin of the site, such as `./` for the homepage, and
`originalUriBaseIds.SITE` gives the origin. The message of a result is the evidence of
the check, which quotes the scanned site.

### Write the report to files as well

```bash
npx honeyguide yoursite.com --format=markdown \
  --json-file=report.json --sarif-file=honeyguide.sarif > report.md
```

`--json-file` and `--sarif-file` write the same documents as `--json` and `--sarif` to a
file, whatever the format on stdout. One scan then gives a report to read, a JSON report
for a later `--baseline`, and a log for code scanning. The directory of the file must
exist: honeyguide checks it before the first request, and exits 2 when it does not. A run
that gives no report writes no file.

### The DOM phase in the report

`--dom` reads the homepage HTML and its external style sheets with jsdom, and adds a
`dom` result to the report. [requests.md](./requests.md) lists its requests and its
limits.

- `dom.errors` lists each DOM rule that threw, with its `id` and a `count` of errors. The
  text and Markdown reports give the same rule ids and counts. The field is absent when no
  rule threw.
- `dom.unreadStyleSheets` is the number of sheets that the scan could not read. The scan
  still reports a control that such a sheet hides, and it does not see a pointer cursor
  from such a sheet.
- `dom.stopped` is set when a limit stopped the DOM phase. The exit code is then 22.

The DOM phase reads the page as a 1024 by 768 screen with scripts off. On 56 real pages it
gives the findings that Chrome gives for the same bytes, except for 1 finding on 1 page.
It follows an `@import` rule in a sheet of the page, and not in an imported sheet. It does
not read a sheet that a script loads. For the page as a user gets it, load
`honeyguide/browser-bundle` in a browser.

## Exit codes

Each outcome has its own exit code, so a CI job can tell a low score from a site that the
scanner could not read:

| Code | Meaning                                                                                                                      |
| ---- | ---------------------------------------------------------------------------------------------------------------------------- |
| 0    | The scan finished and the `--fail-on` gate passed.                                                                           |
| 1    | The `--fail-on` gate failed, or the score is lower than the score of the `--baseline` report. For `verify`: the check fails. |
| 2    | A wrong argument, a target that is not a domain or a URL, or a target that Honeyguide does not scan (a private address).     |
| 20   | The site gave no answer: DNS, connection, timeout, or HTTP 429 on the homepage.                                              |
| 21   | The site blocked the scanner: HTTP 401 or 403, a bot challenge, or a consent or login page on another site. No score.        |
| 22   | The scan did not finish: the deadline, a budget, or an internal error.                                                       |
| 130  | The user stopped the scan with Ctrl-C (SIGINT).                                                                              |

The `--fail-on` gate compares the tier that the report shows, and the readable floor is
part of that tier ([readiness.md](./readiness.md#scoring-model)). So
`--fail-on=struggling` never fails a report that shows `operable`. Give a number in place
of a tier name for a score threshold. Without `--fail-on`, the gate is `not-ready`: a
site in that tier gives exit code 1.

Codes 20 to 22 and 130 print the reason on stderr, and the error code when the error has
one. They print no report. The one exception is a `--dom` phase that a limit stops: the
command then prints the report with `dom.stopped`, and the exit code is 22. 130 is 128
plus the signal number, the code that a shell gives for a command that SIGINT stops.

## The error document

With `--json`, stdout gets one JSON document and nothing else, whatever the exit code.
Codes 0 and 1 give the report, and so does code 22 after a `--dom` phase that a limit
stopped. Each other code gives an error document, and stderr gets the text for a person.
This is the error document for a private address, with exit code 2:

```bash
npx honeyguide http://10.0.0.1 --json
```

```json
{
  "error": {
    "code": "URL_REFUSED",
    "message": "will not scan http://10.0.0.1: refusing to fetch 10.0.0.1: it resolves to 10.0.0.1, which is a private address",
    "reason": "non-public-address"
  }
}
```

A report never has the key `error`. An error document has no other key, so it has no
`score`. `code` is stable: a code of the [Errors table](./readiness.md#errors), or
`INTERNAL_ERROR` for a failure that is not a scan error. `message` is for a person, and
its text can change. Some codes add fields:

| `code`               | Fields                                                                  |
| -------------------- | ----------------------------------------------------------------------- |
| `TARGET_BLOCKED`     | `access` (`challenged` or `forbidden`), `status`, `vendor` (or `null`). |
| `TARGET_UNREACHABLE` | `access` (`unreachable`) and `kind`, when the homepage gave no answer.  |
| `URL_REFUSED`        | `reason`, for example `non-public-address`.                             |

`kind` is `dns`, `network`, `timeout` or `rate-limited`. A wrong argument gives the
error document when `--json` is one of the arguments. `--help` prints the usage text
and no JSON.

## Fix one check: `explain` and `verify`

```bash
npx honeyguide explain llms-txt                # what the check tests, and how to fix it
npx honeyguide verify yoursite.com llms-txt    # run that check only
```

`honeyguide explain <check-id>` prints the guidance of one check: the problem, why it
matters to an agent, the fix steps, an example, and the standard. It sends no request.
The check ids are the `id` values of the report. An id that no check has gives exit code 2
and the list of ids. `--json` gives the same content as one JSON document.

`honeyguide verify <domain-or-url> <check-id>` runs one check on the homepage and gives
the result that a full scan gives for that check. It first sends the request for the
homepage only. A check that reads only that page, such as `heading-hierarchy` or
`json-ld`, has its result after that one request. A check that needs another file of the
site, such as `llms-txt` or `sitemap`, then runs after the requests of a full scan. The
output states the request count.

| Code     | `verify` result                                                       |
| -------- | --------------------------------------------------------------------- |
| 0        | The check passes, or it does not apply to the site (`na`).            |
| 1        | The check fails, or it passes in part (`partial`).                    |
| 2        | A wrong argument: an unknown check id, or an option of the full scan. |
| 20 to 22 | As for a scan. 22 is also a check that the scan could not measure.    |
| 130      | The user stopped the command.                                         |

`verify` takes `--json`, `--timeout`, `--deadline`, `--no-ua-probes` and
`--allow-private-addresses`. With `--json`, stdout gets one document with `site`,
`finalUrl`, `check` (as in the report) and `requestsMade`, or the error document above.
To scan a site that has the host name `explain` or `verify`, give it as a URL:
`honeyguide https://verify`.

## Compare with an earlier scan

```bash
npx honeyguide yoursite.com --json > main.json            # the report to compare with
npx honeyguide preview.yoursite.com --baseline=main.json  # in the CI job of a change
```

`--baseline` compares the scan with the `--json` report in the file. The command prints
the score change and each check that has another status, and exits with code 1 when the
score is lower. With `--json`, the report has the comparison under `baseline`: `score`
(the score of the file), `scoreChange`, and `checks` with `id`, `from` and `to`. Without
the option, `baseline` is `null`. The two reports can be of different URLs, such as the
live site and a preview deployment.

Each report has a `scoringVersion`. The number increases when a weight, a point total, a
tier threshold or the pass condition of a check changes, because an update of Honeyguide
can then change a score with no change on the site. `--baseline` refuses a report with
another scoring version, or with none. The command then sends no request and exits with
code 2. Make a new report for the baseline after such an update.

A check that the scan could not measure counts as zero. So a scan that the deadline
stops early can give a lower score than the baseline.
