# Saved HTML extraction

Use the `bnk_browser` action `parse_html` on an HTML response already saved in the agent workspace. It reads a local file without opening a page, executing scripts, loading resources, or making a second request.

```json
{
  "action": "parse_html",
  "file": "/workspace/results.html",
  "target": "li.card",
  "emptySelector": ".no-results",
  "fields": [
    { "name": "id", "selector": ":scope", "attribute": "data-id" },
    { "name": "title", "selector": "h3" },
    { "name": "link", "selector": "a", "attribute": "href" }
  ]
}
```

The target selects rows. Each field selects the first matching descendant or the row itself with `:scope`. Missing fields return `null`. Relative URLs stay relative. Check `matched`, `elementCount`, and `truncated` before using the rows. The parser accepts up to 2 MiB of UTF-8 HTML and returns at most 100 rows with 30 fields each.

A blank file or a matching empty-state selector permits zero results. Other nonempty responses with no matching rows raise a parse anomaly. A row missing all requested fields also raises an anomaly. Inspect the saved response before retrying. Check the response status and any required fields separately.

Scripts running in the container can import `parseHtml(html, options)` directly from `/usr/local/lib/bnk-browser/parser/index.mjs` to process the same string in memory. Use the same target and fields without a file or action.

Run `npm ci && npm test` in this directory to test the parser.
