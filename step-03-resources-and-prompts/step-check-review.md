# Check of step-03-resources-and-prompts before commit

Checked on 2026-12-22 with the work-checker skill. Pass and fail come from the code's report, [`step-check.md`](step-check.md) (no AI in it, saved unedited). The leads in part 2 are Claude's reading: check each quote yourself before you act on it.

**Where it ran:** your project thread, with `--run --live --save`. Note two environment limits: the code half's `--run` section could not start npm on this machine (`[WinError 2] The system cannot find the file specified`), and its `--live` call was blocked by Cloudflare bot protection (HTTP 403, Error 1010) because of the checker's user agent. Claude re-ran both by hand and recorded what happened under **Not checked / re-run by hand** below.

## 1. What the code found

8 exception(s). For each one, in the code's own words, then the likely cause:

- [ ] **"`claude.png` is missing"** and **"`chatgpt.png` is missing"**. Likely because the step's checklist says screenshots come at the end of the hackathon (`NOTES.md`, "Screenshots are still pending"); check that you still capture them before tagging `step-03-done`.
- [ ] **"no `Hours:` line with numbers"**. The line exists but is blank: "Hours: in class ___ | at home ___ | total ___" (`NOTES.md`, line 7). Fill it in with your own hours.
- [ ] **"no `Practice:` line"**. NOTES.md currently says "Practice: pending". Answer the fifteen questions on your own, then write them as `Practice: 1 B, 2 D, …` — step 22's scorer reads that line.
- [ ] **"no package-lock.json committed"**. The file exists but nothing is staged yet (the report also says "10 changed or new file(s) not committed yet"). Likely resolves when you commit the step in GitHub Desktop; check that `package-lock.json` is in the commit.
- [ ] **"`npm typecheck` exited with code 127 … [WinError 2]"** and **"`npm test` exited with code 127 … [WinError 2]"**. Not a failure of your code: the checker's subprocess could not find `npm` on this Windows machine (the same cause made the skill's own selftest finish 37 of 38). Re-run by hand: `npm run typecheck` and `npm test` in the step folder both passed (4/4) earlier today.
- [ ] **"it answered HTTP 403: … Error 1010: Access denied"**. Not your server: Cloudflare's bot protection blocked the checker's Python user agent. Plain requests from PowerShell reached the same URL and answered normally (see below).

## 2. Claude's review: leads to check yourself

Submission checklist, in the README's order:

- [ ] **Fork synced with the bootcamp repo.** Can't tell from the files. Check in GitHub Desktop.
- [ ] **All code in `step-03-resources-and-prompts/` and pushed.** Evidence missing: the report says "10 changed or new file(s) not committed yet". Review the diff in GitHub Desktop, commit, push.
- [ ] **No secrets committed.** Evidence found: the code's secrets section says "yes" for "No key, token, password or connection string in the step's files", and only `.dev.vars.example` exists.
- [ ] **Deployed and the `/mcp` URL works.** Evidence found: `NOTES.md` line 3 records `https://learn-mcp-step-03.ubaid-raza.workers.dev/mcp`, and Claude's manual live round trip (below) succeeded.
- [ ] **Works in claude.ai or Claude Desktop.** Can't tell from the files: attach a note as a resource and run `summarize_notes` there yourself.
- [ ] **Works in ChatGPT, or NOTES.md records how ChatGPT shows resources and prompts today.** Evidence missing: `NOTES.md` has no ChatGPT observation yet (only the pending screenshot note).
- [ ] **Screenshots `claude.png` and `chatgpt.png`.** Evidence missing (code's exception above).
- [ ] **NOTES.md starts with the live `/mcp` URL.** Evidence found: the code's NOTES.md section reports "yes" for both that and "The URL is this step's Worker".
- [ ] **Reflection: three lines in your own words.** Evidence missing: the lines exist but still read "What I learned: pending" etc. (`NOTES.md`, lines 67–71). The checker only sees the headings — the words have to be yours before you tag.
- [ ] **Tagged `step-03-done` and pushed.** Not yet: the report says "not tagged yet".
- [ ] **Submitted through the form.** Can't tell from the files: only you can do that.

Other leads:

- [ ] **Tests are real, not hollow.** Quote: "lists, reads and cleans up a note resource" drives `create_note` → `resources/list` → `resources/read` → `delete_note` over the MCP endpoint and asserts the untrusted-data label (`test/server.test.ts`, lines 39–62). No `.skip`, `.only` or `expect(true)` found. Check: nothing needed unless you want a test for `resources/list` pagination.
- [ ] **Notifications curl files don't exist yet.** `NOTES.md` says "where `subscriptions-listen.json` contains:" and shows the JSON inline (lines 32–46). Check: create those two files when you demonstrate the list-changed notification, or reword the note to say you paste the JSON into a file yourself.
- [ ] **Tool annotations read right.** Quote: `destructiveHint: true` on `delete_note` (`src/index.ts`, line 335), `readOnlyHint: true` on `list_notes` and `get_note`. Descriptions tell the model which of `list_notes` / `get_note` / `note://` to reach for.

## 3. Not checked / re-run by hand

- **`npm run typecheck` and `npm test`:** the code half could not run them (WinError 2 above). Claude ran both directly in the step folder: typecheck passed, tests 4/4 passed.
- **Live `/mcp`:** the code half got a 403 bot block. Claude called the same URL by hand: `tools/list` returned the four step-03 tools; `resources/templates/list` returned `note://{id}`; `prompts/list` and `prompts/get` (with `tag=pricing`) returned the right messages; `create_note` → `resources/list` → `resources/read` returned the note labelled "untrusted user data"; reading a missing id returned "No note has id …"; `delete_note` removed it. One `resources/list` right after a create came back empty and showed the note a few seconds later (Workers KV eventual consistency, as the tool descriptions warn).
- **Screenshots, defence video, ChatGPT, Claude clients, the deployed secrets:** no command covers these; you do them by hand.

## 4. Your decisions

- [ ] Whether to record how ChatGPT shows resources and prompts today in `NOTES.md` (the checklist accepts that instead of a ChatGPT screenshot).
- [ ] Your own hours, practice answers and reflection — the checker can only see that the lines exist.
- [ ] When to take the two screenshots and whether anything private needs cropping.
- [ ] Anything you want to change about the notification demo before you commit; the code half found no code exception to fix.
