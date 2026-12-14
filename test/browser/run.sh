#!/usr/bin/env bash
# End-to-end tests for bnk-browse. Runs INSIDE the bnk-pi-agent image:
#   docker run --rm --shm-size 256m -v "$PWD/test/browser:/t:ro" bnk-pi-agent bash /t/run.sh
set -uo pipefail
SITE=/t/site
BASE=http://127.0.0.1:8765
mkdir -p /workspace
cd "$SITE" && (python3 -m http.server 8765 >/dev/null 2>&1 &) && sleep 1
cd /tmp

pass=0; fail=0
ok()   { echo "PASS  $1"; pass=$((pass+1)); }
bad()  { echo "FAIL  $1"; echo "$2" | head -20 | sed 's/^/      /'; fail=$((fail+1)); }
expect() { # name, needle, output
  if grep -qF -- "$2" <<<"$3"; then ok "$1"; else bad "$1 (wanted: $2)" "$3"; fi
}
reject() { # name, needle-that-must-NOT-appear, output
  if grep -qF -- "$2" <<<"$3"; then bad "$1 (should not contain: $2)" "$3"; else ok "$1"; fi
}
ref() { # ref of the first snapshot line matching a pattern
  bnk-browse snapshot --max-chars 100000 | grep -m1 -F -- "$1" | sed -E 's/.*\[ref=([^]]+)\].*/\1/'
}

out=$(bnk-browse open "$BASE/" 2>&1)
expect "open shows title + status" '"BNK Test Shop"' "$out"
expect "open shows HTTP status" "HTTP 200" "$out"
expect "snapshot has refs" "[ref=e" "$out"
expect "snapshot sees label-named textbox" 'textbox "Username"' "$out"
expect "snapshot sees iframe content" 'button "Pay now" [ref=f' "$out"
expect "snapshot sees shadow DOM" 'button "Shadow Buy"' "$out"
expect "login form warning" "login form detected" "$out"

out=$(bnk-browse type "$(ref 'textbox "Username"')" "alice" 2>&1)
expect "type into ref" 'ok: typed "alice"' "$out"

out=$(env CRED_TEST_PASSWORD='s3cret-Hunter2' bnk-browse type "$(ref 'textbox "Password"')" --env CRED_TEST_PASSWORD 2>&1)
expect "type --env reports var, not value" 'typed $CRED_TEST_PASSWORD' "$out"
reject "password never echoed" "s3cret-Hunter2" "$out"
out=$(bnk-browse snapshot 2>&1); reject "password redacted in snapshot" "s3cret-Hunter2" "$out"
out=$(bnk-browse eval "document.querySelector('input[type=password]').value" 2>&1); reject "password redacted in eval" "s3cret-Hunter2" "$out"

out=$(bnk-browse select "$(ref 'combobox "Plan"')" Pro 2>&1);        expect "select by label" 'ok: selected ["pro"]' "$out"
out=$(bnk-browse check "$(ref 'checkbox "I agree"')" 2>&1);          expect "check" "checkbox \"I agree\" [checked]" "$out"
out=$(bnk-browse click "$(ref 'button "Sign in"')" 2>&1);            expect "click submits form" "Signed in as alice on pro (agreed)" "$out"

out=$(bnk-browse click "$(ref 'button "Pay now"')" 2>&1);            expect "click inside iframe" 'button "Paid!"' "$out"
out=$(bnk-browse click "$(ref 'button "Shadow Buy"')" 2>&1);         expect "click inside shadow DOM" "bought" "$out"

out=$(bnk-browse drag "$(ref 'button "Drag Card"')" "$(ref 'region "Drop Target"')" 2>&1)
expect "drag element to element" "dropped card-1" "$out"
out=$(bnk-browse drag "$(ref 'slider "Slider Handle"')" --by 120,0 2>&1)
expect "drag by relative offset" "slid 120" "$out"

out=$(bnk-browse wait --text "Late button" 2>&1);                    expect "wait --text for late content" 'button "Late button"' "$out"

out=$(bnk-browse dialogs accept-once 2>&1 && bnk-browse click "$(ref 'button "Delete item"')" 2>&1)
expect "confirm dialog reported" 'confirm dialog accepted: "Really delete?"' "$out"
expect "confirm dialog accepted" "deleted" "$out"

out=$(bnk-browse upload "$(ref '"Attachment" [ref')" "$SITE/upload.txt" 2>&1); expect "upload file" "uploaded upload.txt" "$out"

out=$(bnk-browse click "$(ref 'Download report')" 2>&1; sleep 1; bnk-browse wait 300 --no-snapshot 2>&1)
expect "download saved" "download saved: /workspace/downloads/file.txt" "$out"

out=$(bnk-browse eval "await new Promise(r => setTimeout(() => r(document.title), 50))" 2>&1); expect "eval with await" '"BNK Test Shop"' "$out"
out=$(bnk-browse eval "const a = 2; const b = 3; return a * b" 2>&1);                          expect "eval multi-statement" "6" "$out"

out=$(bnk-browse screenshot /workspace/shots/after-cred.png 2>&1)
expect "masked screenshot works after credentials" "saved: /workspace/shots/after-cred.png" "$out"
bnk-browse open "$BASE/" --session sensitive-check >/dev/null
out=$(bnk-browse screenshot /workspace/shots/private.png --session sensitive-check 2>&1)
expect "sensitive session disables screenshots" "Private session" "$out"
bnk-browse session_close --session sensitive-check >/dev/null
bnk-browse session_close >/dev/null
bnk-browse open "$BASE/" >/dev/null
out=$(bnk-browse screenshot /workspace/shots/a.png --annotate 2>&1)
expect "annotated screenshot saved" "saved: /workspace/shots/a.png" "$out"
expect "annotated legend lists refs" 'button "Sign in" @' "$out"
xy=$(grep -F 'link "Go to page two" @' <<<"$out" | sed -E 's/.*@ ([0-9]+,[0-9]+).*/\1/')
out=$(bnk-browse click --at "$xy" 2>&1);                             expect "click --at coordinates navigates" '"Page Two"' "$out"

out=$(bnk-browse back 2>&1);                                         expect "back" '"BNK Test Shop"' "$out"
out=$(bnk-browse click "$(ref 'Open page two in new tab')" 2>&1);    expect "popup becomes active tab" "new tab opened and now active" "$out"
out=$(bnk-browse tabs 2>&1);                                         expect "tabs lists both" "* 1: Page Two" "$out"
out=$(bnk-browse tab close 2>&1);                                    expect "tab close" "ok: closed tab 1" "$out"

out=$(bnk-browse markdown --max-chars 300 2>&1);                     expect "markdown current page + paging hint" "continue with --offset" "$out"
out=$(bnk-browse text --scroll 6 --max-chars 100000 2>&1);           expect "scroll loads lazy items" "Item 60" "$out"
out=$(bnk-browse markdown "$BASE/page2.html" 2>&1);                  expect "markdown url uses temp tab" "You made it to page two" "$out"
out=$(bnk-browse tabs 2>&1);                                         reject "temp tab didn't disturb session" "Page Two" "$out"

out=$(bnk-browse --session cron open "$BASE/page2.html" 2>&1);       expect "second session" '"Page Two"' "$out"
out=$(bnk-browse tabs 2>&1);                                         reject "sessions isolated" "page2" "$out"

out=$(bnk-browse open "$BASE/missing.html" 2>&1);                    expect "404 surfaced" "HTTP 404" "$out"
out=$(bnk-browse open "https://no-such-host.invalid" 2>&1); code=$?
if grep -Eq "^error: net::ERR_(NAME_NOT_RESOLVED|INTERNET_DISCONNECTED)" <<<"$out"; then ok "offline error"; else bad "offline error" "$out"; fi
[ $code -ne 0 ] && ok "dns error exit code" || bad "dns error exit code" "$code"
reject "no stack traces" "at async" "$out"
out=$(bnk-browse open "$BASE/" --wait-for "#nope" --timeout 1500 2>&1); expect "--wait-for miss is reported" '--wait-for "#nope" did not appear' "$out"
out=$(bnk-browse click e9999 --timeout 2000 2>&1);                   expect "stale ref gives hint" "hint:" "$out"

# Concurrency: parallel commands queue instead of crashing.
for i in 1 2 3; do bnk-browse text "$BASE/page2.html" --max-chars 500 >/tmp/c$i 2>&1 & done; wait
out=$(cat /tmp/c1 /tmp/c2 /tmp/c3); [ "$(grep -c 'You made it to page two' <<<"$out")" -ge 3 ] && ok "3 parallel commands" || bad "3 parallel commands" "$out"

# Scripts take over the profile (daemon is stopped automatically).
cat > /tmp/flow.mjs <<'JS'
import { launchStealthContext } from "/usr/local/lib/bnk-browser/stealth.mjs";
import { aiSnapshot, extractMarkdown } from "/usr/local/lib/bnk-browser/browser-lib.mjs";
const ctx = await launchStealthContext();
const p = ctx.pages()[0];
await p.goto(process.argv[2]);
console.log((await aiSnapshot(p, { interactive: true })).includes("Sign in") ? "script snapshot ok" : "script snapshot missing");
console.log((await extractMarkdown(p)).markdown.slice(0, 40));
await ctx.close();
JS
out=$(bnk-browse run /tmp/flow.mjs "$BASE/" --profile-name isolated-test 2>&1)
expect "named script has its own profile" "script snapshot ok" "$out"
out=$(bnk-browse status --json 2>&1)
expect "named script retains active browser" '"browser": "running"' "$out"
out=$(bnk-browse run /tmp/flow.mjs "$BASE/" 2>&1);                   expect "run script while daemon was up" "script snapshot ok" "$out"
out=$(bnk-browse open "$BASE/page2.html" 2>&1);                      expect "daemon restarts after script" '"Page Two"' "$out"

# Security: hostile download filenames stay inside /workspace/downloads; file:// limited to /workspace.
(python3 /t/evil_server.py &) ; sleep 0.5
bnk-browse open http://127.0.0.1:8766/ --no-snapshot >/dev/null
out=$(bnk-browse click "$(ref 'link "Get file"')" --no-snapshot 2>&1; sleep 1; bnk-browse wait 300 --no-snapshot 2>&1)
expect "hostile download saved inside downloads dir" "download saved: /workspace/downloads/" "$out"
[ ! -e /tmp/pwned.txt ] && [ ! -e /workspace/tmp/pwned.txt ] && ok "download path traversal blocked" || bad "download path traversal blocked" "$(ls -la /tmp/pwned.txt /workspace/tmp 2>&1)"
out=$(bnk-browse open file:///etc/passwd 2>&1);                      expect "file:// outside workspace blocked" "file:// URLs are limited to /workspace" "$out"
reject "no passwd content" "root:x:0:0" "$out"
echo '<title>Local report</title><p>local ok</p>' > /workspace/report.html
out=$(bnk-browse open file:///workspace/report.html 2>&1);           expect "file:// inside workspace allowed" "local ok" "$out"
out=$(bnk-browse open "javascript:alert(1)" 2>&1);                   expect "other schemes blocked" "unsupported URL scheme" "$out"

# Saved responses parse independently of the active page or its scripts.
echo '<!DOCTYPE html><li><a href="/example">One</a></li><li><a href="/other">Two</a></li>' >/workspace/cards.html
fields='[{"name":"link","selector":"a","attribute":"href"}]'
out=$(bnk-browse parse_html cards.html li "$fields" --json 2>&1)
expect "fragment parser returns both bare cards" '"matched": 2' "$out"
out=$(bnk-browse parse_html cards.html article "$fields" 2>&1)
expect "missing rows raise an anomaly" "Parse anomaly" "$out"

# A re-render replaces a button. Only the newly confirmed ref may be clicked.
echo '<textarea oninput="button.replaceWith(button.cloneNode(true))"></textarea><button id="button" onclick="document.title=123">Search</button>' >/workspace/ref-change.html
bnk-browse open file:///workspace/ref-change.html >/dev/null
old=$(ref 'button "Search"')
bnk-browse fill "$(ref textbox)" test >/dev/null
out=$(bnk-browse click "$old" --timeout 2000 2>&1)
expect "stale button stops before click" "Click was not sent" "$out"
out=$(bnk-browse click "$(ref 'button "Search"')" 2>&1)
expect "fresh button reference works" '"123"' "$out"

if [[ "${1:-}" != "--general" ]]; then
out=$(bnk-browse open "$BASE/challenge.html" --no-snapshot 2>&1)
expect "challenge fixture detected" "possible bot challenge / access block (cloudflare)" "$out"
out=$(bnk-browse challenge --timeout 6000 2>&1)
expect "challenge helper solves cloudflare fixture" "ok: challenge solved (cloudflare)" "$out"
expect "challenge helper page cleared" '"Cleared"' "$out"

out=$(bnk-browse doctor 2>&1);                                       expect "doctor clean" '"warnings": []' "$out"
fi
bnk-browse stop >/dev/null
perms=$(stat -c %a /tmp/bnk-browse-daemon.log 2>/dev/null); [ "$perms" = "600" ] && ok "daemon log is 0600" || bad "daemon log is 0600" "$perms"

echo; echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
