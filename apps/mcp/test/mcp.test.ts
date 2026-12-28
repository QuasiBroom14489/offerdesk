import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MemoryFileStore, Offerdesk } from '@offerdesk/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AUTO_APPROVABLE_TOOLS, createServer } from '../src/server.js';

type TextResult = { content: { type: string; text: string }[]; isError?: boolean };

describe('MCP server', () => {
  let desk: Offerdesk;
  let client: Client;

  beforeEach(async () => {
    desk = await Offerdesk.open(':memory:', { files: new MemoryFileStore() });
    const server = createServer(desk);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test', version: '0' });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  });

  afterEach(async () => {
    await client.close();
    desk.close();
  });

  const call = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as TextResult;

  it('lists tools with valid Claude tool names and read-only hints', async () => {
    const { tools } = await client.listTools();
    for (const t of tools) expect(t.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining([...AUTO_APPROVABLE_TOOLS, 'set_status']));
    expect(tools.find((t) => t.name === 'dashboard')?.annotations?.readOnlyHint).toBe(true);
  });

  it('saves company research and reads it back as context for applying', async () => {
    const saved = await call('save_company', {
      name: 'Acme Analytics',
      fit: 'strong',
      fields: ['Data Analytics'],
      why: 'Their team analyzes event data.',
      highlights: ['Pipeline project'],
    });
    expect(saved.isError).toBeFalsy();
    expect(saved.content[0]?.text).toContain('Saved Acme Analytics.');
    expect((await call('list_companies')).content[0]?.text).toMatch(
      /^Acme Analytics \(Best chance · Data Analytics · not applied\)/,
    );
    const ctx = await call('company_context', { company: 'acme analytics' });
    expect(ctx.content[0]?.text).toContain('Their team analyzes event data.');
    expect((await call('company_context', { company: 'Nobody' })).isError).toBe(true);
  });

  it('saves a sent email and reads it back', async () => {
    const args = {
      to: 'dana@acme.example',
      subject: 'Acme internships',
      body: 'Hi Dana,\n\nA phrase to find.',
      sentAt: '2026-12-01T15:00:00Z',
      externalId: 'm1',
      person: { name: 'Dana Reyes', company: 'Acme' },
    };
    expect((await call('save_email', args)).content[0]?.text).toMatch(
      /^Saved: 2026-12-01 to Dana Reyes, Acme: Acme internships/,
    );
    expect((await call('save_email', args)).content[0]?.text).toMatch(/^Already saved/);
    const [email] = await desk.emails.list();
    expect((await call('list_emails', { query: 'phrase' })).content[0]?.text).toContain(email?.id);
    expect((await call('list_emails', { query: 'zzz' })).content[0]?.text).toContain('No saved');
    expect((await call('get_email', { id: email?.id })).content[0]?.text).toContain(args.body);
  });

  it('captures a posting from the screen, flagged, and reports duplicates', async () => {
    const args = {
      company: 'Northwind Analytics',
      role: 'Data Science Intern',
      deadline: '2026-10-20',
      postingUrl: 'https://app.joinhandshake.com/stu/jobs/42',
      source: 'Handshake',
      postingText: 'Build dashboards.',
    };
    const first = await call('capture_posting', args);
    expect(first.isError).toBeFalsy();
    expect(first.content[0]?.text).toMatch(
      /^Added Northwind Analytics — Data Science Intern and flagged/,
    );

    const [app] = await desk.listApplications();
    expect(app).toMatchObject({ flags: ['start'], addedBy: 'vesper', status: 'saved' });

    const again = await call('capture_posting', args);
    expect(again.content[0]?.text).toMatch(/^Already tracked/);
    expect(await desk.listApplications()).toHaveLength(1);
  });

  it('returns tool errors instead of throwing', async () => {
    const bad = await call('capture_posting', {
      company: 'Acme',
      role: 'Intern',
      deadline: 'next week',
    });
    expect(bad.isError).toBe(true);
    const missing = await call('set_status', { id: 'nope', status: 'applied' });
    expect(missing.isError).toBe(true);
    expect(missing.content[0]?.text).toMatch(/not found/);
  });

  it('finds, moves and summarises applications', async () => {
    await desk.capturePosting({ company: 'Acme', role: 'Intern' });
    const listed = await call('list_applications', { flagged: true, query: 'acme' });
    const id = listed.content[0]?.text.match(/\[id ([^\]]+)\]/)?.[1];
    expect(id).toBeTruthy();

    const moved = await call('set_status', { id, status: 'applied' });
    expect(moved.content[0]?.text).toBe('Acme — Intern is now applied.');
    expect((await desk.getApplication(id as string)).flags).toEqual([]);

    const dash = await call('dashboard');
    expect(dash.content[0]?.text).toMatch(/^1 tracked, 1 submitted/);
  });

  it("edits an application's deadline and link, and clears a field with null", async () => {
    const a = await desk.addApplication({
      company: 'Acme',
      role: 'Intern',
      location: 'Remote',
    });

    const res = await call('update_application', {
      id: a.id,
      deadline: '2027-01-15',
      postingUrl: 'https://example.com/jobs/1',
      location: null,
    });
    expect(res.isError).toBeFalsy();
    expect(res.content[0]?.text).toMatch(/^Updated postingUrl, location, deadline on Acme/);

    const after = await desk.getApplication(a.id);
    expect(after.deadline).toBe('2027-01-15');
    expect(after.postingUrl).toBe('https://example.com/jobs/1');
    expect(after.location).toBeNull();
    expect(after.role).toBe('Intern');

    const nothing = await call('update_application', { id: a.id });
    expect(nothing.content[0]?.text).toMatch(/^Nothing to change/);

    const bad = await call('update_application', { id: a.id, deadline: 'next week' });
    expect(bad.isError).toBe(true);

    const missing = await call('update_application', { id: 'nope', deadline: '2027-01-15' });
    expect(missing.isError).toBe(true);
  });

  it('runs and exports table views by name', async () => {
    await desk.addApplication({ company: 'Acme', role: 'Intern', status: 'applied' });
    await desk.addApplication({ company: 'Beta', role: 'Analyst' });

    const views = await call('list_views');
    expect(views.content[0]?.text).toMatch(/Waiting to hear \(built in\) \[id waiting\]/);

    const run = await call('run_view', { view: 'waiting to hear' });
    expect(run.content[0]?.text).toMatch(/^Waiting to hear: 1 row\.\n\nCompany \| Role/);
    expect(run.content[0]?.text).toContain('Acme | Intern');

    const unknown = await call('run_view', { view: 'nope' });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0]?.text).toContain('"Everything"');

    const path = join(mkdtempSync(join(tmpdir(), 'offerdesk-')), 'waiting.csv');
    const saved = await call('export_view', { view: 'waiting', path });
    expect(saved.content[0]?.text).toMatch(/^Saved "Waiting to hear" \(1 row\)/);
    expect(readFileSync(path, 'utf8')).toContain('Acme,Intern');

    const relative = await call('export_view', { view: 'waiting', path: 'out.csv' });
    expect(relative.isError).toBe(true);
  });

  it('lists documents and attaches one to an application', async () => {
    const app = await desk.addApplication({ company: 'Acme', role: 'Intern' });
    const doc = await desk.documents.create(
      { name: 'Resume — data', kind: 'resume' },
      new TextEncoder().encode('pdf'),
      { filename: 'resume.pdf', contentType: 'application/pdf' },
    );

    const attached = await call('attach_document', { applicationId: app.id, documentId: doc.id });
    expect(attached.content[0]?.text).toBe('Attached Resume — data to Acme — Intern.');

    const listed = await call('list_documents');
    expect(listed.content[0]?.text).toMatch(
      /^1 document:\nResume — data \(resume, v1, 1 application\)/,
    );

    const detached = await call('attach_document', {
      applicationId: app.id,
      documentId: doc.id,
      detach: true,
    });
    expect(detached.content[0]?.text).toBe('Detached Resume — data from Acme — Intern.');
    expect((await desk.getApplicationDetail(app.id)).documents).toEqual([]);
  });
});

describe('MCP push_view_to_sheet', () => {
  it('explains that Google must be connected', async () => {
    const desk = await Offerdesk.open(':memory:');
    const server = createServer(desk);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0' });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const res = (await client.callTool({
      name: 'push_view_to_sheet',
      arguments: { view: 'Everything' },
    })) as TextResult;
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toMatch(/Google is not configured/);
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === 'push_view_to_sheet')?.annotations?.openWorldHint).toBe(
      true,
    );
    await client.close();
    desk.close();
  });
});
