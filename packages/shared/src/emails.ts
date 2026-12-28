import { z } from 'zod';

/** Emails the user sent, kept in full so the next one can start from them (ADR 0012). */
export interface SentEmail {
  id: string;
  contactId: string | null;
  contactName: string | null;
  companyName: string | null;
  to: string;
  cc: string[];
  subject: string;
  body: string;
  sentAt: number;
  createdAt: number;
}

export const NewSentEmail = z.object({
  to: z.string().trim().email(),
  cc: z.array(z.string().trim().email()).default([]),
  subject: z.string().trim().default(''),
  body: z.string().trim().min(1),
  /** When it was sent, in epoch ms. Defaults to now. */
  sentAt: z.number().int().positive().optional(),
  /** Who it went to. Without one, the person is matched by address, then created from `person`. */
  contactId: z.string().min(1).nullish(),
  person: z
    .object({
      name: z.string().trim().min(1),
      company: z.string().trim().nullish(),
      title: z.string().trim().nullish(),
      howMet: z.string().trim().nullish(),
    })
    .nullish(),
  /** The mail provider's message id, so importing the same email twice keeps one copy. */
  externalId: z.string().min(1).nullish(),
  /** Off when the outreach was already logged by hand under a different time. */
  logOutreach: z.boolean().default(true),
});
export type NewSentEmail = z.input<typeof NewSentEmail>;

/**
 * Mail clients hard-wrap plain text at about 72 columns, which pastes badly.
 * Rejoin lines that only broke because the next word didn't fit. Text with any
 * long line was never wrapped, so it is left alone.
 */
export function unwrapText(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines.some((l) => l.length > 80 && l.includes(' ') && !/https?:\/\//.test(l))) {
    return lines.join('\n');
  }
  const out: string[] = [];
  let prev = '';
  for (const line of lines) {
    const word = line.split(' ', 1)[0] ?? '';
    const wrapped = prev !== '' && word !== '' && prev.length + 1 + word.length > 70;
    if (wrapped && !/^([-*•]|\d+[.)])$/.test(word)) out[out.length - 1] += ` ${line}`;
    else out.push(line);
    prev = line;
  }
  return out.join('\n');
}

const TITLE = /^(mr|mrs|ms|miss|mx|dr|prof|professor|fr|sr)\b\.?/i;

/** How to greet someone: their first name, or all of it when it starts with a title. */
export function greetingName(name: string): string {
  const n = name.trim();
  return TITLE.test(n) ? n : (n.split(/\s+/)[0] ?? '');
}

/** Last words people drop when they shorten a company's name in an email. */
const DROPPABLE =
  /\s+(automotive|brands|capital|co|company|computing|corp|corporation|enterprises|financial|group|holdings|inc|industries|international|labs|llc|software|solutions|sports|systems|technologies|technology)\.?$/i;

/**
 * What an email calls a company, longest first. The tracker may say "Harbor
 * Sports (HFS)" where the email says "Harbor Sports", "Harbor" and "HFS".
 */
export function companyWordings(company: string, text: string): string[] {
  const inside = /\(([^)]+)\)/.exec(company)?.[1]?.trim() ?? '';
  const bare = company.replace(/\s*\([^)]*\)/g, '').trim();
  return [...new Set([company.trim(), bare, bare.replace(DROPPABLE, ''), inside])]
    .filter((w) => w.length > 1 && wholeWord(w).test(text))
    .sort((x, y) => y.length - x.length);
}

/** Matches a name on its own, not inside a longer word. "PlayBox" also matches "playBox". */
function wholeWord(term: string, flags = ''): RegExp {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const first = term.charAt(0);
  const either =
    /\p{Lu}/u.test(first) && /\p{Lu}/u.test(term.slice(1)) && /\p{Ll}/u.test(term)
      ? `[${first}${first.toLowerCase()}]${escaped.slice(1)}`
      : escaped;
  return new RegExp(`(?<![\\p{L}\\p{N}])${either}(?![\\p{L}\\p{N}])`, `u${flags}`);
}

export interface Reuse {
  /** Who the new email greets, e.g. "Dana" or "Ms. Reyes". */
  greeting?: string;
  /** What the original calls its company (`companyWordings`), and what replaces it. */
  fromCompany?: string[];
  toCompany?: string;
}

/** A new email from a sent one: greeting and company swapped, everything else untouched. */
export function reuseEmail(
  email: Pick<SentEmail, 'subject' | 'body'>,
  { greeting, fromCompany = [], toCompany }: Reuse,
): { subject: string; body: string } {
  const company = (s: string) =>
    toCompany && !fromCompany.includes(toCompany)
      ? fromCompany.reduce((t, w) => t.replace(wholeWord(w, 'g'), () => toCompany), s)
      : s;
  let body = company(email.body);
  if (greeting) {
    body = body.replace(
      /^(\s*(?:Hi|Hello|Hey|Dear|Good (?:morning|afternoon|evening))\s+)[^,\n]+(?=,)/i,
      (_, hello: string) => hello + greeting,
    );
  }
  return { subject: company(email.subject), body };
}

/** Names from the original email that the new one still mentions, to catch before sending. */
export function leftovers(
  text: string,
  original: Pick<SentEmail, 'contactName'>,
  fromCompany: string[],
  next: { name?: string; company?: string },
): string[] {
  const name = (original.contactName ?? '').replace(TITLE, '').trim();
  const kept = `${next.name ?? ''} ${next.company ?? ''}`;
  return [...new Set([...name.split(/\s+/), ...fromCompany])].filter(
    (t) => t.length > 1 && wholeWord(t).test(text) && !wholeWord(t).test(kept),
  );
}
