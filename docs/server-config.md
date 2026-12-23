# Config examples for web servers and hosting platforms

The guidance of a check says what to change, for example "send this header". This
document shows how to make that change on Nginx, Apache, Caddy, Vercel, Netlify,
Cloudflare and Shopify.

Each example is the minimum for the check. Change the values for your site before you
use them. After the change, scan the site again and look at the evidence of the check.

## Checks that this document covers

| Check                                                                 | Correction                                | Section                                                       |
| --------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------- |
| `https-transport`                                                     | The `Strict-Transport-Security` header    | [Response headers](#response-headers)                         |
| `security-headers`                                                    | Three or more of four security headers    | [Response headers](#response-headers)                         |
| `llms-txt`, `agents-md`                                               | A text file at a fixed path               | [Files at a fixed path](#files-at-a-fixed-path)               |
| `ai-crawler-access`, `sitemap`                                        | `robots.txt` and the sitemap              | [Files at a fixed path](#files-at-a-fixed-path)               |
| `mcp-discovery`, `a2a-agent-card`, `agents-json`, `commerce-protocol` | A JSON file below `/.well-known/`         | [Files at a fixed path](#files-at-a-fixed-path)               |
| `openapi-spec`, `oauth-discovery`                                     | A JSON or YAML file, or a `Link` header   | [Files at a fixed path](#files-at-a-fixed-path)               |
| `agent-friendly-404`                                                  | Status 404 for a path that does not exist | [A missing path must give 404](#a-missing-path-must-give-404) |
| `markdown-negotiation`                                                | Markdown for `Accept: text/markdown`      | [Markdown for agents](#markdown-for-agents)                   |
| `meta-robots-indexable`                                               | No `noindex` in the `X-Robots-Tag` header | [Other headers](#other-headers)                               |
| `content-freshness`                                                   | The `Last-Modified` header                | [Other headers](#other-headers)                               |

The guidance of each check gives the content of its file. This document gives only the
server config.

## How the examples were tested

The Nginx, Apache, Caddy and Cloudflare Pages examples ran on a local server: Nginx
1.30 and Caddy 2.11 in containers, Apache 2.4, and `wrangler pages dev` 4.81. A scan with
Honeyguide of each server gave `pass` for each check that the example corrects, with one
exception. The local servers had no HTTPS, so the scan could not grade
`https-transport`. A request with `curl` showed the header.

These examples did not run on the platform:

- Vercel: the `vercel.json` example is valid for the JSON schema that Vercel publishes.
- Netlify: the `netlify.toml` example parses as TOML. The `_headers` syntax is the
  syntax of the Netlify docs.
- Cloudflare for a proxied site: the steps are the steps of the Cloudflare docs.
- Shopify: the template names are the names of the Shopify docs. One public Shopify
  store gave the files and the headers that the Shopify section describes.

## Response headers

`https-transport` passes when the homepage is served over HTTPS with a
`Strict-Transport-Security` header that has a `max-age` above 0.

`security-headers` passes when the homepage has three or more of these four:

- `Content-Security-Policy` that restricts one resource type or more. A
  `Content-Security-Policy-Report-Only` header does not count.
- `X-Content-Type-Options: nosniff`.
- Frame protection: `X-Frame-Options`, or `frame-ancestors` in the policy.
- `Referrer-Policy`.

Read these cautions before you send the headers:

- A browser remembers `Strict-Transport-Security` for the `max-age` time. Send it only
  when each page of the site, and each subdomain if you use `includeSubDomains`, works
  over HTTPS.
- The policy `default-src 'self'` blocks each resource from another origin. A site that
  loads scripts, fonts or images from another origin needs a wider policy.

### Nginx

Put the lines in the `server` block. The `always` parameter adds the header to error
responses too ([nginx docs](https://nginx.org/en/docs/http/ngx_http_headers_module.html)).

```nginx
add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
add_header X-Content-Type-Options "nosniff" always;
add_header X-Frame-Options "SAMEORIGIN" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
add_header Content-Security-Policy "default-src 'self'" always;
```

A `location` block that has an `add_header` line of its own does not inherit these lines.
Repeat them in that block. From Nginx 1.29.3, `add_header_inherit merge;` changes that
rule.

### Apache

Put the lines in the virtual host or in `.htaccess`. They need `mod_headers`, and
`.htaccess` needs `AllowOverride FileInfo`
([Apache docs](https://httpd.apache.org/docs/2.4/mod/mod_headers.html)).

```apache
Header always set Strict-Transport-Security "max-age=31536000; includeSubDomains"
Header always set X-Content-Type-Options "nosniff"
Header always set X-Frame-Options "SAMEORIGIN"
Header always set Referrer-Policy "strict-origin-when-cross-origin"
Header always set Content-Security-Policy "default-src 'self'"
```

### Caddy

Put the block in the site block of the Caddyfile
([Caddy docs](https://caddyserver.com/docs/caddyfile/directives/header)).

```caddyfile
header {
	Strict-Transport-Security "max-age=31536000; includeSubDomains"
	X-Content-Type-Options nosniff
	X-Frame-Options SAMEORIGIN
	Referrer-Policy strict-origin-when-cross-origin
	Content-Security-Policy "default-src 'self'"
}
```

### Vercel

Put the block in `vercel.json` in the root of the project
([Vercel docs](https://vercel.com/docs/project-configuration/vercel-json)).

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "headers": [
    {
      "source": "/(.*)",
      "headers": [
        { "key": "Strict-Transport-Security", "value": "max-age=31536000; includeSubDomains" },
        { "key": "X-Content-Type-Options", "value": "nosniff" },
        { "key": "X-Frame-Options", "value": "SAMEORIGIN" },
        { "key": "Referrer-Policy", "value": "strict-origin-when-cross-origin" },
        { "key": "Content-Security-Policy", "value": "default-src 'self'" }
      ]
    }
  ]
}
```

### Netlify

Put a file with the name `_headers` in the publish directory
([Netlify docs](https://docs.netlify.com/manage/routing/headers/)):

```text
/*
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  X-Content-Type-Options: nosniff
  X-Frame-Options: SAMEORIGIN
  Referrer-Policy: strict-origin-when-cross-origin
  Content-Security-Policy: default-src 'self'
```

Or put the block in `netlify.toml`:

```toml
[[headers]]
for = "/*"
[headers.values]
Strict-Transport-Security = "max-age=31536000; includeSubDomains"
X-Content-Type-Options = "nosniff"
X-Frame-Options = "SAMEORIGIN"
Referrer-Policy = "strict-origin-when-cross-origin"
Content-Security-Policy = "default-src 'self'"
```

Netlify does not add these headers to a response of a function, of an edge function or
of a proxied site. That code must send the headers.

### Cloudflare

For a Cloudflare Pages project, put a file with the name `_headers` in the build output
directory ([Cloudflare docs](https://developers.cloudflare.com/pages/configuration/headers/)):

```text
/*
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  X-Content-Type-Options: nosniff
  X-Frame-Options: SAMEORIGIN
  Referrer-Policy: strict-origin-when-cross-origin
  Content-Security-Policy: default-src 'self'
```

Pages does not add these headers to a response of a Pages Function. The function must
send the headers.

For a site that Cloudflare proxies, use the dashboard:

- `Strict-Transport-Security` and `X-Content-Type-Options`: on the **Edge Certificates**
  page, select **Enable HSTS**. Set **Max Age**, and set **No-Sniff Header** to on
  ([Cloudflare docs](https://developers.cloudflare.com/ssl/edge-certificates/additional-options/http-strict-transport-security/)).
- The other headers: on the Rules **Overview** page, select **Create rule**, then
  **Response Header Transform Rule**. Select **Set static**, and give the header name and
  the value
  ([Cloudflare docs](https://developers.cloudflare.com/rules/transform/response-header-modification/create-dashboard/)).

### Shopify

The Shopify docs give no setting for the response headers of an online store with a
Liquid theme. The public store in the test sent `Strict-Transport-Security`,
`X-Content-Type-Options`, `X-Frame-Options` and a policy with `frame-ancestors`, so both
checks pass without a change. A Hydrogen storefront sets its headers in code.

## Files at a fixed path

These checks read a file at a fixed path. Put the file in the directory that the server
or the platform publishes as the root of the site:

| Check               | Path                                                                                                     |
| ------------------- | -------------------------------------------------------------------------------------------------------- |
| `llms-txt`          | `/llms.txt`                                                                                              |
| `agents-md`         | `/AGENTS.md`                                                                                             |
| `ai-crawler-access` | `/robots.txt`                                                                                            |
| `sitemap`           | The sitemap that `robots.txt` names in a `Sitemap:` line                                                 |
| `mcp-discovery`     | `/.well-known/mcp.json` or `/.well-known/mcp/server-card.json`. A reference in llms.txt gives `partial`. |
| `a2a-agent-card`    | `/.well-known/agent-card.json`                                                                           |
| `agents-json`       | `/.well-known/agents.json`                                                                               |
| `commerce-protocol` | `/.well-known/ucp` or `/.well-known/acp.json`                                                            |
| `openapi-spec`      | `/openapi.json`, `/openapi.yaml` or another path of `docs/readiness.md`                                  |
| `oauth-discovery`   | `/.well-known/oauth-authorization-server` and the other OAuth paths                                      |

These faults are common:

- The server refuses each path that starts with a dot, so `/.well-known/` gives 403 or 404. Remove that rule for `/.well-known/`.
- A file with no extension, such as `/.well-known/ucp`, gets no JSON content type. The
  examples below set the type.
- The server answers a missing file with the HTML of the app. The next section corrects
  that.

### Nginx

Nginx serves the files from the `root` directory. Give the type of a file with no
extension:

```nginx
location = /.well-known/ucp {
    default_type application/json;
}
```

### Apache

Apache serves the files from the `DocumentRoot`. `AddType` and `ForceType` need
`mod_mime`:

```apache
AddType text/markdown .md
<Files "ucp">
    ForceType application/json
</Files>
```

### Caddy

`file_server` serves the files from the `root` directory. Give the type of a file with no
extension:

```caddyfile
header /.well-known/ucp Content-Type application/json
```

### Vercel

Put the files in the directory that the project publishes as static files. Give the type
of a file with no extension in `vercel.json`, in the `headers` list:

```json
{
  "source": "/.well-known/ucp",
  "headers": [{ "key": "Content-Type", "value": "application/json" }]
}
```

### Netlify and Cloudflare Pages

Put the files in the publish directory (Netlify) or the build output directory
(Cloudflare Pages). Give the type of a file with no extension in `_headers`:

```text
/.well-known/ucp
  Content-Type: application/json
```

### Express

In Express, serve the text file before the static middleware. This example assumes
`public/llms.txt` contains the site's guidance. The explicit content type makes the
response independent of filename-to-MIME configuration.

```js
import express from "express";
import { readFile } from "node:fs/promises";

const app = express();

app.get("/llms.txt", async (_request, response, next) => {
  try {
    const content = await readFile("public/llms.txt", "utf8");
    response.type("text/plain").send(content);
  } catch (error) {
    next(error);
  }
});

app.get("/", async (request, response, next) => {
  response.vary("Accept");
  if (!request.accepts("text/markdown")) return next();

  try {
    const markdown = await readFile("public/index.md", "utf8");
    response.type("text/markdown").send(markdown);
  } catch (error) {
    next(error);
  }
});

app.use(express.static("public"));
app.use((_request, response) => {
  response.status(404).type("text/plain").send("Not found");
});

app.listen(3000);
```

Keep the final 404 handler after the static middleware. Do not add a catch-all that sends
`index.html` with status 200 for unknown paths. The root handler adds `Vary: Accept`
before passing an HTML request to the static middleware.

### Next.js (App Router)

Put `llms.txt` and `index.md` in the `public/` directory. Next.js serves public files
from the site root, so `public/llms.txt` is available at `/llms.txt` with a
`text/plain` content type.

Use middleware to negotiate Markdown for the homepage and add `Vary: Accept` to both
the Markdown and HTML responses. This example uses the root middleware convention:

```ts
import { NextRequest, NextResponse } from "next/server";

export function middleware(request: NextRequest) {
  if (
    request.nextUrl.pathname === "/" &&
    request.headers.get("accept")?.includes("text/markdown")
  ) {
    const markdownUrl = request.nextUrl.clone();
    markdownUrl.pathname = "/index.md";
    const response = NextResponse.rewrite(markdownUrl);
    response.headers.set("Vary", "Accept");
    return response;
  }

  const response = NextResponse.next();
  if (request.nextUrl.pathname === "/") {
    response.headers.set("Vary", "Accept");
  }
  return response;
}

export const config = {
  matcher: ["/"],
};
```

Next.js returns a real 404 for an unmatched route by default. If the app has a catch-all
route or a middleware rewrite that sends unknown paths to the homepage, remove that
fallback or call `notFound()` from the catch-all route. A custom `app/not-found.tsx`
can change the 404 page without changing its status.

### Shopify

A merchant cannot put a file in the root of a Shopify store. Shopify serves these paths:

- `/agents.md`, `/llms.txt` and `/llms-full.txt`. Shopify generates the content. To
  change it, add the template `templates/agents.md.liquid` to the theme
  ([Shopify docs](https://shopify.dev/docs/storefronts/themes/architecture/templates/agents-md-liquid)).
  The public store in the test also answered `/AGENTS.md`, the path that `agents-md`
  reads.
- `/robots.txt`. To change it, add the template `templates/robots.txt.liquid` to the
  theme
  ([Shopify docs](https://shopify.dev/docs/storefronts/themes/architecture/templates/robots-txt-liquid)).
  The template replaces the file that Shopify generates, so compare the two results
  before you publish.
- `/sitemap.xml` and `/.well-known/ucp`. Shopify generates both.

## A missing path must give 404

`agent-friendly-404` fails when a path that does not exist gives status 200. The file
checks above also fail when a missing file gives the HTML of the app, because the
scanner does not accept HTML as `llms.txt` or as a JSON document.

- Nginx, Apache and Caddy: a static file server gives 404 for a missing file. The fault
  comes from a fallback rule for a single-page app, for example
  `try_files $uri /index.html;` in Nginx. Limit that rule to the routes of the app.
- Netlify: the rewrite rule `/* /index.html 200` gives the app for each missing path.
  Limit the rule to the routes of the app.
- Vercel: a rewrite with the source `/(.*)` to `/index.html` has the same effect. Limit
  its `source`.
- Cloudflare Pages: a project with no `404.html` file in its root gives the homepage for
  each missing path. Add a `404.html` file
  ([Cloudflare docs](https://developers.cloudflare.com/pages/configuration/serving-pages/)).
  In the local test, a missing path gave status 200 without that file and status 404 with
  it.

## Markdown for agents

`markdown-negotiation` passes when a request for the homepage with
`Accept: text/markdown` gets a response with the type `text/markdown` and a `Vary` header
that lists `Accept`. The examples serve a file `index.md` next to `index.html`.

### Nginx

Put the `map` block in the `http` block and the other lines in the `server` block:

```nginx
map $http_accept $markdown {
    default            "";
    "~*text/markdown"  ".md";
}

server {
    add_header Vary "Accept" always;

    include /etc/nginx/mime.types;
    types {
        text/markdown md;
    }

    location = / {
        try_files /index$markdown /index.html =404;
    }
}
```

### Apache

The lines need `mod_rewrite`, `mod_headers` and `mod_mime`:

```apache
AddType text/markdown .md
Header merge Vary "Accept"

RewriteEngine On
RewriteCond %{HTTP_ACCEPT} text/markdown
RewriteRule ^/?$ /index.md [L]
```

### Caddy

```caddyfile
header +Vary Accept

@markdown {
	path /
	header Accept *text/markdown*
}
header @markdown Content-Type "text/markdown; charset=utf-8"
rewrite @markdown /index.md
```

### Express

The Express example in [Files at a fixed path](#express) serves `index.md` when the
homepage request accepts Markdown. It also sends `Vary: Accept` for the HTML response,
because the representation depends on that request header.

### Next.js (App Router)

The Next.js middleware example in [Files at a fixed path](#nextjs-app-router) rewrites
the homepage to the public `index.md` file for Markdown requests. It sends
`Vary: Accept` for both representations. Keep the matcher limited to the homepage;
other routes should continue through Next.js routing so missing paths retain their 404
status.

### Cloudflare

For a site that Cloudflare proxies, the setting **Markdown for Agents** converts the HTML
to Markdown for a request with `Accept: text/markdown`. Select the zone, go to **Agent
Readiness**, then **Markdown for Agents**, and turn on **Serve Markdown to AI agents**.
The Cloudflare docs say that the Pro, Business and Enterprise plans have this setting
([Cloudflare docs](https://developers.cloudflare.com/fundamentals/reference/markdown-for-agents/)).

A Cloudflare Pages project has no config file for this. A Pages Function must select the
response.

### Vercel, Netlify and Shopify

A config file cannot select the response by the `Accept` header on these platforms:

- Vercel: a rewrite in `vercel.json` can test a request header with `has`, but a file
  that exists has precedence over a rewrite. The homepage exists, so the rewrite does not
  run. Use middleware or the server code of the framework.
- Netlify: a redirect rule can test the country, the language, a role, a cookie and the
  query. It cannot test the `Accept` header. Use an edge function.
- Shopify: the Shopify docs give no setting for this.

## Other headers

- `meta-robots-indexable` fails when the homepage has `noindex` in an `X-Robots-Tag`
  header. Find the line that sets the header (`add_header` in Nginx, `Header set` in
  Apache, `header` in Caddy, or the `headers` config of the platform) and remove it for
  the pages that agents must read.
- `content-freshness` passes with a `Last-Modified` header. Nginx, Apache and Caddy send
  it for a static file. If a proxy or an application removes it, the check also accepts
  `dateModified` in JSON-LD or a `<time datetime>` element in the page.
- `openapi-spec` also finds an API description through a `Link` header on the homepage.
  Add the header with the same directive as the security headers. The value is
  `</openapi.json>; rel="service-desc"`, with the path of your description.
