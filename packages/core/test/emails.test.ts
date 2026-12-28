import {
  companyWordings,
  greetingName,
  leftovers,
  reuseEmail,
  unwrapText,
} from '@offerdesk/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { Offerdesk } from '../src/offerdesk.js';

// Fictional people and companies only (house rules).
describe('sent emails (ADR 0012)', () => {
  const now = Date.UTC(2026, 11, 28, 12);
  const sentAt = now - 86_400_000;
  let desk: Offerdesk;

  beforeEach(async () => {
    desk = await Offerdesk.open(':memory:', { now: () => now });
  });

  const outreach = async (contactId: string) =>
    (await desk.events.forContact(contactId)).filter((e) => e.kind === 'outreach.sent');

  it('stores the text, adds the person and logs the outreach once', async () => {
    const input = {
      to: 'Dana@acme.example',
      subject: 'Acme internships',
      body: 'Hi Dana,\n\nHello.',
      sentAt,
      externalId: 'msg-1',
      person: { name: 'Dana Reyes', company: 'Acme' },
    };
    const { email, created } = await desk.saveEmail(input);
    expect(created).toBe(true);
    expect(email).toMatchObject({ contactName: 'Dana Reyes', companyName: 'Acme', sentAt });
    expect(await outreach(email.contactId as string)).toMatchObject([
      { ts: sentAt, payload: { channel: 'email', summary: 'Acme internships' } },
    ]);

    expect(await desk.saveEmail(input)).toMatchObject({ created: false, email: { id: email.id } });
    // The same address without case is the same person.
    const next = await desk.saveEmail({ to: 'dana@acme.example', body: 'Following up.' });
    expect(next.email.contactId).toBe(email.contactId);
    expect(await desk.listContacts()).toHaveLength(1);
    expect(await desk.emails.list()).toHaveLength(2);
  });

  it('does not log twice, and fills in an address that was missing', async () => {
    const c = await desk.addContact({ name: 'Lee Park', company: 'Acme' });
    await desk.logOutreach({ contactId: c.id, channel: 'email', at: sentAt });
    await desk.saveEmail({ to: 'lee@acme.example', contactId: c.id, body: 'Hi Lee,', sentAt });
    expect(await outreach(c.id)).toHaveLength(1);
    expect((await desk.getContact(c.id)).email).toBe('lee@acme.example');
    await desk.saveEmail({ to: 'other@acme.example', contactId: c.id, body: 'Hi', sentAt });
    expect((await desk.getContact(c.id)).email).toBe('lee@acme.example');
    await desk.saveEmail({
      to: 'lee@acme.example',
      body: 'Hi',
      sentAt: sentAt - 9e6,
      logOutreach: false,
    });
    expect(await outreach(c.id)).toHaveLength(1);
  });

  it('deletes the text but keeps the history, within one workspace', async () => {
    const { email } = await desk.saveEmail({
      to: 'dana@acme.example',
      body: 'Hi',
      person: { name: 'Dana' },
    });
    const other = desk.forWorkspace('other');
    expect(await other.emails.list()).toEqual([]);
    await expect(other.emails.remove(email.id)).rejects.toThrow('email');
    await desk.emails.remove(email.id);
    expect(await desk.emails.list()).toEqual([]);
    expect(await outreach(email.contactId as string)).toHaveLength(1);
  });

  it('saves nothing when the person is unknown to the workspace', async () => {
    await expect(
      desk.saveEmail({ to: 'a@acme.example', body: 'Hi', contactId: 'nope' }),
    ).rejects.toThrow('contact');
    expect(await desk.emails.list()).toEqual([]);
  });
});

describe('writing from a sent email', () => {
  const email = {
    subject: 'Harbor data internships',
    body: 'Hi Mr. Lee,\n\nDana said Harbor hires interns. Harborview is different.\n\nHarbor, thanks!',
  };

  it('swaps the greeting and the company as the email words it', () => {
    const fromCompany = companyWordings('Harbor Sports (HFS)', email.body);
    expect(fromCompany).toEqual(['Harbor']);
    expect(reuseEmail(email, { greeting: 'Sam', fromCompany, toCompany: 'A$&B' })).toEqual({
      subject: 'A$&B data internships',
      body: 'Hi Sam,\n\nDana said A$&B hires interns. Harborview is different.\n\nA$&B, thanks!',
    });
    expect(reuseEmail(email, { greeting: '', fromCompany, toCompany: '' })).toEqual(email);

    const text = 'PlayBox Sports is big. I like playBox, PBS.';
    const all = companyWordings('PlayBox Sports (PBS)', text);
    expect(all).toEqual(['PlayBox Sports', 'PlayBox', 'PBS']);
    expect(
      reuseEmail({ subject: '', body: text }, { fromCompany: all, toCompany: 'Acme' }).body,
    ).toBe('Acme is big. I like Acme, Acme.');
    // Only generic endings are dropped: "The" and "State" aren't companies.
    expect(companyWordings('The Home Store', 'The best')).toEqual([]);
    expect(companyWordings('State Mutual', 'State University')).toEqual([]);
  });

  it('greets by first name, or in full with a title', () => {
    expect(greetingName('Dana Reyes')).toBe('Dana');
    expect(greetingName('Mrs. Reyes')).toBe('Mrs. Reyes');
  });

  it('points out names left over from the original', () => {
    const original = { contactName: 'Mr. David Lee' };
    expect(leftovers(email.body, original, ['Harbor'], { name: 'Sam', company: 'Acme' })).toEqual([
      'Lee',
      'Harbor',
    ]);
    expect(
      leftovers(email.body, original, ['Harbor'], { name: 'Ann Lee', company: 'Harbor' }),
    ).toEqual([]);
  });

  it('rejoins hard-wrapped lines and leaves real breaks alone', () => {
    const wrapped =
      "I'm most interested in roles where data and software meet: bringing data\ntogether and building dashboards.\n\nThank you\n\n--\nAlex Rivera\nState University";
    expect(unwrapText(wrapped)).toBe(
      "I'm most interested in roles where data and software meet: bringing data together and building dashboards.\n\nThank you\n\n--\nAlex Rivera\nState University",
    );
    const typed = `${'word '.repeat(30)}end\nNext line`;
    expect(unwrapText(typed)).toBe(typed);
  });
});
