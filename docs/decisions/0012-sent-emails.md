# 0012 — Sent emails: keep the text, write the next one from it

Status: accepted (2026-12-28)

## Context

Outreach emails are mostly the same letter with a different person and company.
The log recorded *that* an email went out with a one-line summary, but the
wording stayed in the mail client, so each new email meant digging up an old one.

## Decision

- A new `emails` table (migration v11) keeps the recipient, cc, subject, full
  text and send time, linked to a contact. The fact that it was sent stays an
  `outreach.sent` event; the text is separate, so it can be deleted without
  touching history.
- `saveEmail` is one step: match the person by address (or add them), store the
  text, and log the outreach unless an email is already logged within a minute
  of that time. `external_id` (the mail provider's message id) is unique per
  workspace, so saving a message twice keeps one copy.
- Hard-wrapped plain text is rejoined on save, so it pastes cleanly.
- **Reuse is plain substitution, with no model**: the greeting and the company's
  name are swapped, and nothing else changes. The page warns when the original
  person or company is still mentioned.
- OfferDesk doesn't send mail. The composer opens the draft in Gmail or copies
  it, and "I sent it" saves it. Reading a mailbox would need Google's restricted
  Gmail scopes; until then an assistant with mail access saves sent messages
  with the `save_email` MCP tool when asked.
- Interfaces: `GET/POST /api/emails`, `GET/DELETE /api/emails/:id`; MCP
  `list_emails` and `get_email` (read-only) and `save_email` (asks).

## Consequences

- An email sent straight from the mail client isn't saved until the user, or an
  assistant they ask, saves it.
- "Open in Gmail" puts the draft in a Google URL, as any compose link does.
