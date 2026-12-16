---
name: security-check
description: Review a change for security regressions. Use as the security gate of the build loop, and before reporting done any change to request handlers, auth, permissions, a public or integration API, file handling, emails, background jobs or dependencies.
---

# Security review

## Scope

`git diff origin/<base>...HEAD` and the untracked files, where `<base>` is `baseBranch` in `.claude/workflows/loop.config.json`. Read the project's own security docs, by heading, for what the change touches. Learn how this framework, at the installed version, does auth, sessions, forgery protection and output escaping before judging the code against it.

## Check

1. **Auth in every handler.** Each request handler that reads or writes checks who is asking, itself. A parent route's, layout's or middleware's check is not a boundary unless the framework guarantees it runs on every path to the handler; check that it does.
2. **Tenancy.** Every query is scoped to the caller's account or tenant. A record that belongs to someone else answers "not found", not "forbidden", and never leaks its data. Records with no owner column are scoped through their parent.
3. **Permissions.** Checked on the server through the project's one permission path. A hidden control is matched by a server refusal. An ID from the request is never trusted to say whose data it is.
4. **Forgery.** Every state-changing request is protected the way the framework expects, and a refusal is handled as a failure, never shown as a success.
5. **Indexes and caches never authorize.** A consent or access flag is read from the stored record, never from a search index or cache, even when the query filtered on it.
6. **Public and integration endpoints** return no private data, are rate limited, check their credential, and refuse what their contract doesn't allow. An origin allowlist binds browsers only; it is not an authorization boundary.
7. **Injection and output.** No raw SQL built from input, no unescaped user content in HTML, no string-built HTML in emails, no shell commands built from input. Redirects go only to allowed destinations.
8. **Files.** Uploads are checked for type and size, stored outside the web root or behind signed URLs, and served with the right content type.
9. **Secrets and logs.** No secret, token, session id or personal data in a URL, a log line, page data sent to the browser, or client code. A new secret is set in every environment that reads it, and nowhere in the repo.
10. **Dependencies.** A new package is necessary, maintained and pinned in the lockfile, and the package manager's audit adds no high or critical advisory.
11. **Rate limits and audit records** for anything new that sends messages, stores files, signs in or changes access or money.
12. **Security tests still prove what they claim.** A test that greps for a word only proves the word is in a file, not that it is on the request path; check the path yourself.
13. **Session lifetime and renewal.** A session ends after a set time, on sign-out, and when the person is removed or their sign-in method changes. Renewing it on use never keeps it alive without limit, and a removed person's open session stops working on their next request. Check the cookie's lifetime and flags (HttpOnly, Secure, SameSite) and what sign-out and removal do to sessions already open.
14. **Limits under parallel requests.** A rate limit, try counter, one-time code or single-use link holds when the same request arrives many times at once. The count is taken and checked in one atomic step (a conditional update, a unique constraint, a transaction), never read and then written. Two parallel wrong codes count as two, and a code or invite used twice at once works once.
15. **Locking out someone else.** A limit keyed on an address or account anyone can type (sign-in codes, resets, invites) can't be used to lock its real owner out. Another person's wrong tries don't stop the owner signing in, or the pause is short and the owner has another way in. Sending to an address someone else typed is limited per address and per sender.
16. **Identity provider claims.** A sign-in through an identity provider is trusted only on checked claims: the issuer and audience, `email_verified` true, and the hosted domain (`hd` for Google, the tenant for Microsoft) matching the account's domain, never the email's domain alone. A personal account on a work address is refused where the project's rules say so.
17. **Block lists are complete.** A list that refuses things (personal email domains, reserved names, file types, redirect hosts) is checked against the real set it stands for, after case, subdomains, plus addressing, trailing dots and lookalike characters are normalized. Prefer an allow list where one is possible, and name what the block list misses.
18. **Sibling actions share one rule.** Every action on the same data gets the same check. If sending an invite needs a role and a workspace, so do send, resend, cancel and accept; if reading a record is scoped, so are its export, its count and its search result. List the siblings and check each one.
19. **A second actor in every test of a guarded write.** Each write behind a permission or tenancy check has a test where a second person (another role, another workspace, signed out) tries it, is refused, and leaves the record unchanged. A test with one actor only proves the owner can do it.

## Report

Findings most severe first, each with the file and line, the concrete way it could be abused, and the fix. Say what you checked and found clean.
