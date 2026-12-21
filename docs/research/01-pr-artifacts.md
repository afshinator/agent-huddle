# Pull request artifacts (GitHub, public preview)

Primary sources only.

## What it is (not Actions workflow artifacts)

GitHub pull request artifacts are Markdown or HTML documents attached to a pull request, shown in a PR **Artifacts** tab. They are evidence about a change (demos, analysis, reports), not the diff and not GitHub Actions `upload-artifact`/`download-artifact` workflow artifacts.

- "Pull requests now have an Artifacts tab, a dedicated place for people, apps, and agents to attach analysis, demos, and other kinds of interactive evidence about a change." (changelog)
- "An artifact is a Markdown or HTML document attached to a pull request. Markdown artifacts can include images and videos. HTML artifacts can also be richly interactive. Each artifact can be tied to a specific commit, so you know which version it describes." (changelog)
- "Artifacts are not GitHub Actions artifacts; to download those, use `gh run download`." (`gh pr-artifact --help`)

Sources:
- Changelog: GitHub Changelog, "Pull request artifacts are now in public preview" (public preview announcement)
- Docs (how-to): https://docs.github.com/pull-requests/how-tos/review-pull-requests/adding-artifacts-to-a-pull-request
- REST API reference: https://docs.github.com/en/rest/pulls/artifacts
- Sample repo: https://github.com/github/pr-artifacts-getting-started (linked from changelog)

## Status / enablement

- Public preview on github.com; subject to change. (changelog, docs)
- Enabled **per GitHub account** (not per repo): profile picture → **Feature preview** → **Pull Request Artifacts** → **Enable**. (docs: "To enable the feature for your account…"; changelog: "Enable artifacts by opening the Feature Preview tab…")
- After enabling, open a PR and select the **Artifacts** tab. Enabling the preview does not create reports; artifacts appear only when published. (docs)

## What to publish (content)

Docs/changelog examples: visual before/after screenshots (UI diff), performance analysis, architecture diagrams, code tours, code review summaries. Copilot code review publishes its overview as an artifact. Agents can read artifacts to investigate regressions, suggest improvements, or confirm fixes. (changelog)

Formats:
- Markdown (`generic`) — written explanations/reports; can include images and videos. (docs, changelog)
- HTML (`embedded_html`) — rendered/interactive reports; self-contained HTML. (docs, changelog, REST)

## How to publish

### GitHub CLI extension `gh-pr-artifact` (preview)

- Install: `gh extension install github/gh-pr-artifact`
- Publish file: `gh pr-artifact publish <pr-number|pr-url> <file>[#<name>]...`
- Publish from stdin/body: `gh pr-artifact publish <pr> --body-file - --name "Name"` (or `--body`)
- HTML: pass a `.html`/`.htm` file (becomes `embedded_html`); or force with `--type {generic|embedded_html}`
- Attach images/video referenced by Markdown: `--attach ./path.png` (docs example: `--attach ./screenshots/before.png`)
- Associate with a commit: `--commit <full-oid>` (defaults to PR head; explicit empty = unassociated). (`gh pr-artifact publish --help`)
- Same name updates/replaces your artifact's content with a new version; other users' artifacts with the same name are not touched. (`gh pr-artifact publish --help`)
- Name rules (from `gh pr-artifact publish --help` and REST `identifier`): cannot contain some characters (e.g. parentheses) — removed on publish; names must start with a letter or number, end with a letter, number, or combining mark, and contain only letters, numbers, combining marks, spaces, periods, hyphens, and underscores. Avoid long or special-character names.
- Type is immutable: publishing a different type under an existing name fails. (`gh pr-artifact publish --help`, REST)
- Other commands: `list`, `view`, `edit` (restore an earlier version with `edit --restore-version`), `delete`. (`gh pr-artifact --help`)
- Local check: `gh extension list` and `gh pr-artifact --help` confirm installation and available commands.

### REST API (public preview, versioned)

- Base: `https://api.github.com` with `Accept: application/vnd.github+json` and the `X-GitHub-Api-Version` header per REST docs; bearer token.
- `GET /repos/{owner}/{repo}/pulls/{pull_number}/artifacts` — list (read). Query: `commit_oid` = `current` (default, PR head) | full OID | `all`; paged (`page`, `per_page`). Default returns newest retained version per artifact matching current head, falling back to newest retained version with no commit association; artifacts with neither omitted.
- `GET /repos/{owner}/{repo}/pulls/{pull_number}/artifacts/{identifier}` — get by number (digits-only) plus retained versions page.
- `PUT /repos/{owner}/{repo}/pulls/{pull_number}/artifacts/{identifier}` — create or update **by name** (a digits-only identifier is treated as a number, not a name). Body: `{ type?: "generic"|"embedded_html", body: string, commit_oid?: string }`. Omitted type defaults to `generic`; type cannot change; HTML requires `embedded_html`. Auth + write permission required.
- `DELETE /repos/{owner}/{repo}/pulls/{pull_number}/artifacts/{identifier}` exists (REST reference).
- Fine-grained token permission: "Pull requests" repository permission — read for list/get, write for create/update. (REST)

### GitHub MCP Server

- Enable `pull_request_artifacts` feature in server config; give agent the PR URL and a specific request; agent reads/writes artifacts. (docs; requires a GitHub MCP Server version that supports this feature — confirm version before wiring.)

### GitHub Actions / Agentic Workflows / Copilot automations

- "You can create automations to publish artifacts using GitHub Actions, Agentic Workflows, and Copilot automations." (changelog) Publish by calling REST API or `gh pr-artifact` from the workflow; confirm `GITHUB_TOKEN` permissions needed for PR-artifact write when wiring (REST requires "Pull requests" write).

## Reading / trust

- Check the artifact's commit association and the report's contents before relying on its conclusions. (docs)
- "The artifacts available on a pull request depend on what people and tools have published. Enabling the preview does not automatically create reports." (docs)

## Recommendation (adoption pattern)

Before automating, confirm the repo's existing CI gate, trigger (`push` vs `pull_request`), any produced report files, and token/permission requirements.

### Recommended use (small, evidence-first)

- **Manual/ad-hoc first (no workflow change).** When a PR needs human/agent review evidence, publish a short Markdown artifact from the developer/agent machine:
  - Do not write scratch report files to `/tmp`; follow repo scratch/temp rules and clean up.
  - Good first artifacts: a **check report** (test/typecheck result, commit, command run) and, when relevant, a **static-analysis summary** (the repo's health/lint/dead-code output summarized to Markdown). Keep them factual; do not claim green if the command failed.
  - Publish with a stable name so updates replace the prior version: `gh pr-artifact publish <pr-url|number> --name "ci-check" --body-file <report.md>`.
  - This needs no CI change and proves the path works.

- **Automate only after one manual artifact proves useful.** Add a `pull_request` workflow (separate from or alongside the existing CI workflow) that:
  - runs the same gate as CI;
  - writes a Markdown summary file (pass/fail, commit SHA, command, short output tail on failure) to `$RUNNER_TEMP` or a workspace file;
  - publishes with `gh pr-artifact publish ${{ github.event.pull_request.number }} --body-file <file> --name "ci-check"`.
  - Use `GITHUB_TOKEN`/`gh` auth; set the workflow/job permission required for PR artifact write (REST requires "Pull requests" repository permission write — confirm the exact `permissions:` key/value against GitHub Actions permissions docs before merging, because this preview feature's permission mapping is not stated on the changelog page).
  - Do **not** replace Actions `upload-artifact` concerns with PR artifacts; they solve different problems. Add Actions artifact upload only when a workflow-run file handoff is needed.

- **Do not publish noisy/high-churn artifacts by default.** Only publish when a report answers a review question (did the gate pass on this commit? what did the analysis flag?). Avoid per-step dumps.

- **HTML artifacts later, only for a real visual/report need.** Default to Markdown. Use `embedded_html` only for a self-contained report that is meaningfully interactive/visual. Keep it self-contained.

- **Agent rule.** Agents may publish a PR artifact when they open/update a PR and have concrete evidence (check output, analysis summary). They must state the exact command run and commit; never publish a green claim without the command output behind it. Prefer a stable artifact name so reruns update the same artifact.

## Open decisions (confirm before automating)

- Does the repo have a `pull_request` workflow, or is CI push-only? Automating PR artifacts requires a `pull_request` workflow decision.
- Is there a stable report producer/format (e.g. JUnit/coverage/HTML/Markdown summary script)? Pick one before automating.
- Exact GitHub Actions `permissions:` value for PR artifact write via `GITHUB_TOKEN` should be confirmed against current GitHub Actions + PR-artifacts docs at implementation time (preview feature).
- Feature is preview and per-account; collaborators/reviewers must enable it to see the tab UX as intended (REST/CLI publish still works per auth/permissions).
