import {
  companyWordings,
  greetingName,
  leftovers,
  reuseEmail,
  type SentEmail,
} from '@offerdesk/shared';
import { useMemo, useState } from 'react';
import { Link, useLocation, useSearch } from 'wouter';
import { useContacts, useDeleteEmail, useEmails, useSaveEmail } from '../api';
import { buttonClass, Field, inputClass, quietButtonClass } from '../components/Dialog';
import { ServerDown } from './Home';

const day = (ts: number) =>
  new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

const recipient = (e: SentEmail) =>
  [e.contactName ?? e.to, e.companyName].filter(Boolean).join(', ');

/** Emails (ADR 0012): what you sent, in full, to write the next one from. */
export function Emails() {
  const { data, isPending, error } = useEmails();
  const [query, setQuery] = useState('');

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (data ?? []).filter(
      (e) => !q || `${recipient(e)} ${e.to} ${e.subject} ${e.body}`.toLowerCase().includes(q),
    );
  }, [data, query]);

  if (isPending) return <p className="text-faint">Loading…</p>;
  if (error) return <ServerDown message={error.message} />;

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-medium">Emails</h1>
          <p className="text-sm text-muted">What you’ve sent. Start a new one from any of them.</p>
        </div>
        <Link href="/emails/new" className={buttonClass}>
          Write an email
        </Link>
      </header>
      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Person, company or phrase…"
        aria-label="Filter emails"
        className={`${inputClass} w-full sm:w-80`}
      />
      {rows.length ? (
        <EmailList emails={rows} reuse />
      ) : (
        <p className="py-8 text-sm text-faint">
          {data.length
            ? `No email matches “${query}”.`
            : 'No emails saved yet. Write one here, or ask Claude to save the ones you’ve sent.'}
        </p>
      )}
    </div>
  );
}

export function EmailList({ emails, reuse = false }: { emails: SentEmail[]; reuse?: boolean }) {
  return (
    <ul className="divide-y divide-line">
      {emails.map((e) => (
        <li key={e.id} className="flex items-center gap-4">
          <Link
            href={`/emails/${e.id}`}
            className="flex min-w-0 flex-1 items-center justify-between gap-4 py-3 hover:text-accent"
          >
            <span className="min-w-0">
              <span className="block truncate font-medium">{recipient(e)}</span>
              <span className="block truncate text-sm text-muted">
                {e.subject || '(no subject)'}
              </span>
            </span>
            <span className="shrink-0 text-sm text-faint">{day(e.sentAt)}</span>
          </Link>
          {reuse && (
            <Link href={`/emails/new?from=${e.id}`} className={quietButtonClass}>
              Reuse
            </Link>
          )}
        </li>
      ))}
    </ul>
  );
}

export function EmailPage({ id }: { id: string }) {
  const { data, isPending, error } = useEmails();
  const remove = useDeleteEmail();
  const [, navigate] = useLocation();
  const [confirming, setConfirming] = useState(false);

  if (isPending) return <p className="text-faint">Loading…</p>;
  if (error) return <ServerDown message={error.message} />;
  const e = data.find((x) => x.id === id);
  if (!e) return <p className="text-muted">That email isn’t saved here.</p>;

  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <header className="flex flex-col gap-3">
        <div>
          <Link href="/emails" className="text-sm text-faint hover:text-accent">
            Emails
          </Link>
          <h1 className="mt-1 text-2xl font-medium tracking-tight">
            {e.subject || '(no subject)'}
          </h1>
          <p className="mt-1 text-sm text-muted">
            To{' '}
            {e.contactId ? (
              <Link href={`/people/${e.contactId}`} className="text-fg underline">
                {recipient(e)}
              </Link>
            ) : (
              e.to
            )}
            {e.cc.length > 0 && `, cc ${e.cc.join(', ')}`} on {day(e.sentAt)}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link href={`/emails/new?from=${e.id}`} className={buttonClass}>
            Write a new one from this
          </Link>
          <CopyButton text={e.body} />
          <button
            type="button"
            className={quietButtonClass}
            disabled={remove.isPending}
            onClick={() =>
              confirming
                ? remove.mutate(e.id, { onSuccess: () => navigate('/emails') })
                : setConfirming(true)
            }
          >
            {confirming ? 'Delete the saved text?' : 'Delete'}
          </button>
        </div>
        {remove.error && <p className="text-sm text-bad">{remove.error.message}</p>}
      </header>
      <p className="whitespace-pre-wrap break-words">{e.body}</p>
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  return (
    <button
      type="button"
      className={quietButtonClass}
      onClick={() =>
        navigator.clipboard.writeText(text).then(
          () => setState('copied'),
          () => setState('failed'),
        )
      }
    >
      {{ idle: 'Copy text', copied: 'Copied', failed: 'Couldn’t copy' }[state]}
    </button>
  );
}

/** `?from=` an email to start from, `?to=` a person to write to. Both optional. */
export function ComposeEmail() {
  const emails = useEmails();
  const contacts = useContacts();
  const params = new URLSearchParams(useSearch());

  if (emails.isPending || contacts.isPending) return <p className="text-faint">Loading…</p>;
  const error = emails.error ?? contacts.error;
  if (error || !emails.data || !contacts.data) {
    return <ServerDown message={error?.message ?? 'No data'} />;
  }
  return (
    <Composer
      emails={emails.data}
      contacts={contacts.data}
      initialFrom={params.get('from') ?? ''}
      initialTo={params.get('to') ?? ''}
    />
  );
}

const NEW_PERSON = '';

function Composer({
  emails,
  contacts,
  initialFrom,
  initialTo,
}: {
  emails: SentEmail[];
  contacts: NonNullable<ReturnType<typeof useContacts>['data']>;
  initialFrom: string;
  initialTo: string;
}) {
  const [, navigate] = useLocation();
  const save = useSaveEmail();
  const [fromId, setFromId] = useState(initialFrom);
  const [person, setPerson] = useState(() => fields(contacts, initialTo));
  // Until something is typed, the draft follows the original and the person above it.
  const [edited, setEdited] = useState<{ subject: string; body: string } | null>(null);

  const from = emails.find((e) => e.id === fromId) ?? null;
  const fromCompany = from?.companyName
    ? companyWordings(
        from.companyName,
        `${from.subject}
${from.body}`,
      )
    : [];
  const filled = from
    ? reuseEmail(from, {
        greeting: person.greeting.trim(),
        fromCompany,
        toCompany: person.company.trim(),
      })
    : { subject: '', body: '' };
  const draft = edited ?? filled;
  const stale = from ? leftovers(`${draft.subject}\n${draft.body}`, from, fromCompany, person) : [];

  const set = (patch: Partial<typeof person>) => setPerson((p) => ({ ...p, ...patch }));
  const to = person.email.trim();
  const ready = to !== '' && draft.body.trim() !== '' && (person.id || person.name.trim());

  const gmail = `https://mail.google.com/mail/?${new URLSearchParams({
    view: 'cm',
    fs: '1',
    to,
    su: draft.subject,
    body: draft.body,
  })
    .toString()
    .replace(/\+/g, '%20')}`;

  const sent = () =>
    save.mutate(
      {
        to,
        subject: draft.subject,
        body: draft.body,
        contactId: person.id || null,
        person: person.id
          ? null
          : { name: person.name.trim(), company: person.company.trim() || null },
      },
      { onSuccess: (e) => navigate(`/emails/${e.id}`) },
    );

  return (
    <div className="flex max-w-3xl flex-col gap-6">
      <header>
        <Link href="/emails" className="text-sm text-faint hover:text-accent">
          Emails
        </Link>
        <h1 className="mt-1 text-2xl font-medium tracking-tight">Write an email</h1>
      </header>

      <Field label="Start from">
        <select
          className={inputClass}
          value={fromId}
          onChange={(e) => {
            setFromId(e.target.value);
            setEdited(null);
          }}
        >
          <option value="">Blank</option>
          {emails.map((e) => (
            <option key={e.id} value={e.id}>
              {recipient(e)}: {e.subject || '(no subject)'} ({day(e.sentAt)})
            </option>
          ))}
        </select>
      </Field>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="To">
          <select
            className={inputClass}
            value={person.id}
            onChange={(e) => setPerson(fields(contacts, e.target.value))}
          >
            <option value={NEW_PERSON}>Someone new</option>
            {contacts.map((c) => (
              <option key={c.id} value={c.id}>
                {[c.name, c.companyName].filter(Boolean).join(', ')}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Email address">
          <input
            type="email"
            className={inputClass}
            value={person.email}
            onChange={(e) => set({ email: e.target.value })}
          />
        </Field>
        {!person.id && (
          <Field label="Name">
            <input
              className={inputClass}
              value={person.name}
              onChange={(e) =>
                set({ name: e.target.value, greeting: greetingName(e.target.value) })
              }
            />
          </Field>
        )}
        <Field label="Greet them as">
          <input
            className={inputClass}
            value={person.greeting}
            placeholder="Dana, or Ms. Reyes"
            onChange={(e) => set({ greeting: e.target.value })}
          />
        </Field>
        <Field
          label={
            fromCompany.length ? `Company (replaces “${fromCompany.join('” and “')}”)` : 'Company'
          }
        >
          <input
            className={inputClass}
            value={person.company}
            onChange={(e) => set({ company: e.target.value })}
          />
        </Field>
      </div>

      <div className="flex flex-col gap-3">
        <Field label="Subject">
          <input
            className={inputClass}
            value={draft.subject}
            onChange={(e) => setEdited({ ...draft, subject: e.target.value })}
          />
        </Field>
        <Field label="Message">
          <textarea
            className={`${inputClass} min-h-96 resize-y leading-relaxed`}
            value={draft.body}
            onChange={(e) => setEdited({ ...draft, body: e.target.value })}
          />
        </Field>
        {from && edited && (
          <p className="text-sm text-muted">
            You’ve edited this, so changing the person above won’t update it.{' '}
            <button type="button" className="text-fg underline" onClick={() => setEdited(null)}>
              Discard my edits
            </button>
          </p>
        )}
        {stale.length > 0 && (
          <p className="rounded-md bg-attention-bg px-3 py-2 text-sm text-attention">
            Still mentions {stale.map((s) => `“${s}”`).join(' and ')} from the original.
          </p>
        )}
        {from && (
          <p className="text-sm text-faint">
            Only the greeting and company change. Rewrite the lines that were personal to{' '}
            {from.contactName ?? from.to}.
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <a href={gmail} target="_blank" rel="noreferrer" className={buttonClass}>
          Open in Gmail
        </a>
        <CopyButton key={draft.body} text={draft.body} />
        <button
          type="button"
          className={quietButtonClass}
          disabled={!ready || save.isPending}
          onClick={sent}
        >
          I sent it
        </button>
        <span className="text-sm text-faint">
          “I sent it” saves this text and logs the outreach. If you changed it in Gmail, change it
          here first.
        </span>
      </div>
      {save.error && <p className="text-sm text-bad">{save.error.message}</p>}
    </div>
  );
}

function fields(contacts: NonNullable<ReturnType<typeof useContacts>['data']>, id: string) {
  const c = contacts.find((x) => x.id === id);
  return {
    id: c?.id ?? NEW_PERSON,
    name: c?.name ?? '',
    email: c?.email ?? '',
    company: c?.companyName ?? '',
    greeting: c ? greetingName(c.name) : '',
  };
}
