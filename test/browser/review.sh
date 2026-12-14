#!/usr/bin/env bash
set -euo pipefail
python3 -m http.server --directory /t/site 8765 >/dev/null 2>&1 &
base=http://127.0.0.1:8765
b(){ bnk-browse "$@" --json; }
b open "$base/" | jq -e '.status==200'
b status|jq '{protocol,engine:.stealth.engine}'
b dialogs accept-once --session isolated-alpha
b status --session beta|jq -e '.dialogs=="dismiss"'
b eval 'localStorage.setItem("fixture","one")'
b open "$base/" --session legacy >/dev/null
b eval 'localStorage.getItem("fixture")' --session legacy | jq -e '.result=="one"'
b session_close --session legacy >/dev/null
b eval 'localStorage.getItem("fixture")' | jq -e '.result=="one"'
b open "$base/" --session isolated-alpha >/dev/null
b eval 'localStorage.getItem("fixture")' --session isolated-alpha | jq -e 'has("result") and .result==null'
if b batch '[{"action":"wait","ms":5},{"action":"click","target":"#missing","timeout":300}]' >/tmp/failed;then exit 1;fi
jq -e '.ok==false and .data.completedSteps==1 and .data.outcome=="failed"' /tmp/failed
b batch '[{"action":"click","target":"a[href*=page2]"},{"action":"wait","ms":5}]' |jq -e '.completedSteps==1 and .outcome=="paused"'
b verify --params '{"conditions":[{"urlContains":"page2"}]}'|jq -e .verified
b checkpoint --params '{"step":"review"}'
b resume|jq -e .samePage
b snapshot_diff|jq -e '.added|length>0'
b snapshot_diff|jq -e '.added|length==0'
b screenshot /tmp/test.png --annotate >/dev/null
test -s /tmp/test.png
b handoff
if b click e3;then exit 1;fi
BNK_BROWSER_SUPERVISOR=1 b preview |jq -e '.image|length>100'
BNK_BROWSER_SUPERVISOR=1 b release
b session_close --session isolated-alpha
b open "$base/data.html" >/dev/null
b extract_table |jq -e '.rows[1]==["Ada","12"]'
b extract_schema --params '{"fields":[{"name":"quantity","selector":"#amount","type":"number"}]}' |jq -e '.values.quantity==12'
b accessibility |jq -e '.tree|contains("Ada")'
b permissions |jq -e '.permissions|length>0'
b pdf |jq -e '.file|endswith(".pdf")'
b download_wait |jq -e '.size>0'
b console_errors |jq -e '.errors|type=="array"'
b click '#download' >/dev/null
b download_wait |jq -e '.status=="saved"'
b download_list|jq -e '.downloads|length==2'
b snapshot --command-id once >/dev/null
if b snapshot --command-id once >/dev/null;then exit 1;fi
b result once |jq -e '.status=="completed"'
b wait 6000 --command-id running >/tmp/wait-result & waitpid=$!
sleep 0.4
b cancel running |jq -e '.status=="uncertain"'
if wait "$waitpid";then exit 1;fi
b open "$base/" >/dev/null
BNK_BROWSER_LEASE=fixture BNK_BROWSER_FIRST=1 CRED_TEST=value b type 'input[name=u]' --env CRED_TEST --fast >/dev/null
if b open "$base/page2.html" >/dev/null;then exit 1;fi
BNK_BROWSER_LEASE=fixture BNK_BROWSER_LAST=1 CRED_TEST=fixture b type 'input[type=password]' --env CRED_TEST --fast >/dev/null
b screenshot /tmp/after-cred.png >/dev/null
test -s /tmp/after-cred.png
b open "$base/" --session sensitive-check >/dev/null
if b screenshot /tmp/private.png --session sensitive-check;then exit 1;fi
test ! -e /tmp/private.png
b session_close --session sensitive-check >/dev/null
b stop
echo "Browser control checks passed"
