---
allowed-tools: Bash(gh issue view:*), Bash(gh search issues:*), Bash(gh issue list:*)
description: Find duplicate GitHub issues
---

Find up to three duplicates of a GitHub issue.

Handle the task yourself by default. Limit tool use to `gh` in the given repo.

1. Read the issue and comments with
   `gh issue view NUMBER --repo OWNER/REPO --json state,title,body,comments`.
   Stop for closed issues, issues with your previous duplicate report, or
   cases that need no deduplication, such as positive feedback or broad
   product feedback without a specific proposal.
2. Summarize the problem. Run distinct searches with
   `gh search issues --repo OWNER/REPO`. Vary the queries using symptoms,
   error text and alternative names for the feature.
3. Exclude the original issue and repeated hits. Read each candidate with
   `gh issue view` and discard those describing a different problem.
   If no matches remain, report that privately and stop.
4. Show the owner the target issue and a draft linking up to three matches,
   strongest first. Posting with `gh issue comment` requires the owner's
   explicit approval of that comment on that issue.

Use this format with the actual count. Omit the auto-closure notice and
prevention instructions unless the repository has that automation enabled.

---

Found 3 possible duplicate issues:

1. <link to issue>
2. <link to issue>
3. <link to issue>

This issue will be automatically closed as a duplicate in 3 days.

- If your issue is a duplicate, please close it and 👍 the existing issue instead
- To prevent auto-closure, add a comment or 👎 this comment

> 🤖 Generated with Claude Code

---
