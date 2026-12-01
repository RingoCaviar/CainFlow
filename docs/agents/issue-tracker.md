# Local issue tracker

This guide describes how to manage issues. The issue records themselves live in `.scratch/<feature>/issues/<id>-<short-title>.md` and are excluded from Git.

## Find or create an issue

- To list open issues from the repository root, run `rg --no-ignore --hidden -l '^status: open\s*$' .scratch -g '**/issues/*.md'`. Filter each record’s frontmatter for labels, dependencies, or assignee as needed.
- To fetch a ticket such as `model-settings#002`, read the entire matching file at `.scratch/model-settings/issues/002-*.md`. Use the full ID in dependencies and commit messages.
- To create or publish an issue, create its feature directory if needed and use the template below. Allocate the next three-digit ID after the highest used by that feature. Start a new feature at `001`. Never reuse an ID.

## Issue template

```markdown
---
id: <feature>#<id>
status: open
labels:
  - ready-for-agent
blocked_by: []
assignee:
---

# <Title>

## Context

<Reason for the work and relevant constraints>

## Acceptance criteria

- [ ] <Observable result>

## Activity

- <YYYY-MM-DD>: Created.

## Resolution
```

## Work and close

1. Choose an open, unassigned issue whose dependencies are all closed. Follow feature map order when available, otherwise use the lowest eligible ID. List dependencies as full IDs in `blocked_by`.
2. Claim the issue as the first write of implementation. Set `assignee` and append a dated entry to `## Activity`. Append later updates there so earlier entries remain available. Keep `labels` current using the [triage labels](triage-labels.md).
3. Verify every acceptance criterion before closing. Check the completed items, record the outcome in `## Resolution`, append a dated closing entry, and change `status` from `open` to `closed`.

## Features with a wayfinding map

Keep `Notes`, `Decisions so far`, `Fog`, and an ordered list of child issue IDs in `.scratch/<feature>/map.md`. Each child uses the issue template and one additional label from `wayfinder:research`, `wayfinder:prototype`, `wayfinder:grilling`, or `wayfinder:task`. When closing a child, record its answer in the issue and add its ID and decision summary to the map’s `Decisions so far`.
