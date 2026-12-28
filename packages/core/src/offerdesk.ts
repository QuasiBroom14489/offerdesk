import { randomUUID } from 'node:crypto';
import {
  type AnyEvent,
  type Application,
  type ApplicationDetail,
  ApplicationPatch,
  CapturePosting,
  type CompanyContext,
  type CompanyDetail,
  type CompanyProfilePatch,
  type CompanySummary,
  type Contact,
  type ContactDetail,
  type Dashboard,
  type Document,
  type DocumentKind,
  type EventPayload,
  type EventSource,
  type Flag,
  type FollowUp,
  NewApplication,
  type NewCompany,
  NewContact,
  NewSentEmail,
  type PipelineStats,
  type PostingDraft,
  ReadScreenshots,
  type Report,
  type ScreenshotMode,
  type ScreenshotRead,
  type SentEmail,
  type Status,
  unwrapText,
  ViewSpec,
  type ViewSpecInput,
} from '@offerdesk/shared';
import { Companies } from './companies.js';
import type { OfferdeskConfig } from './config.js';
import { type PostingReader, postingReaderFromEnv } from './connectors/anthropic/index.js';
import { Connections } from './connectors/connections.js';
import { credentialStoreFromEnv } from './connectors/credentials.js';
import {
  type Fetch,
  type GoogleConfig,
  GoogleService,
  googleConfigFromEnv,
} from './connectors/google/index.js';
import type { CredentialStore } from './connectors/types.js';
import { isoDate } from './dates.js';
import { type Db, openDb } from './db.js';
import { foldApplication, followUpsDue, groupBy, pipelineStats } from './derive.js';
import { Documents, foldAttachments } from './documents.js';
import { Emails } from './emails.js';
import { NotFoundError, UnavailableError } from './errors.js';
import { EventLog } from './events.js';
import { fileStoreFromEnv } from './files/index.js';
import { type FileStore, sha256 } from './files/store.js';
import { ProfessionalProfile } from './profile/service.js';
import { type RowFacts, rowFacts } from './reports/columns.js';
import { toCsv, toXlsx } from './reports/export.js';
import { DEFAULT_VIEW_ID } from './reports/presets.js';
import { runView } from './reports/run.js';
import { type ViewSheet, ViewSheets } from './reports/view-sheets.js';
import { Views } from './reports/views.js';
import { ScreenshotQueue } from './screenshots.js';

interface ApplicationRow {
  id: string;
  company_id: string;
  company_name: string;
  role: string;
  posting_url: string | null;
  location: string | null;
  season: string | null;
  deadline: string | null;
  source: string | null;
  created_at: number;
}

interface ContactRow {
  id: string;
  company_id: string | null;
  company_name: string | null;
  name: string;
  title: string | null;
  email: string | null;
  linkedin: string | null;
  how_met: string | null;
  created_at: number;
}

export interface OfferdeskOptions {
  /** Days of silence before something shows up as a follow-up. */
  followUpAfterDays?: number;
  /** Injectable clock, for tests and demo seeding. */
  now?: () => number;
  /** Tenant boundary. A local install is the single workspace 'local' (ADR 0002). */
  workspaceId?: string;
  /** Where document bytes live (ADR 0006). Without one, the library is read-only metadata. */
  files?: FileStore | null;
  /** Where connector secrets live (ADR 0007). Without one, no connector can connect. */
  credentials?: CredentialStore | null;
  /** The Google OAuth client (ADR 0007). Without one, Google is unavailable. */
  google?: GoogleConfig | null;
  /** HTTP for connectors; tests pass a fake. */
  fetch?: Fetch;
  /** Reads postings out of screenshots (ADR 0008). Without one, screenshot capture is off. */
  postingReader?: PostingReader | null;
}

/** What happened to one picked Drive file. */
export interface DriveImport {
  fileId: string;
  outcome: 'created' | 'new-version' | 'unchanged';
  document: Document;
}

/** "Jane Doe Resume 2026.pdf" → resume. The user can change it afterwards. */
function guessKind(filename: string): DocumentKind {
  if (/r[ée]sum[ée]|\bcv\b/i.test(filename)) return 'resume';
  if (/cover/i.test(filename)) return 'cover-letter';
  if (/transcript/i.test(filename)) return 'transcript';
  if (/portfolio/i.test(filename)) return 'portfolio';
  if (/writing|essay|sample/i.test(filename)) return 'writing-sample';
  return 'other';
}

/** A saved view by id, an ad-hoc spec, or both (the spec wins; the view names the export). */
export interface ReportInput {
  viewId?: string;
  spec?: ViewSpecInput;
}

/**
 * One workspace's whole state, read in three queries. Every read model is
 * derived from this in memory, so a request costs a fixed number of round
 * trips however many applications there are (it matters against a hosted
 * database, ADR 0005).
 */
interface Snapshot {
  events: AnyEvent[];
  applications: Application[];
  contacts: Contact[];
}

/**
 * The application service. The HTTP server, the MCP server and the CLI are all
 * thin shells over this class — nothing that decides or remembers lives in them.
 */
export class Offerdesk {
  readonly profile: ProfessionalProfile;
  readonly companies: Companies;
  readonly events: EventLog;
  readonly connections: Connections;
  readonly views: Views;
  readonly documents: Documents;
  /** The text of sent emails; save them with `saveEmail` (ADR 0012). */
  readonly emails: Emails;
  readonly google: GoogleService;
  readonly viewSheets: ViewSheets;
  /** Screenshot readings waiting for the owner's reader; null without file storage (ADR 0009). */
  readonly screenshotQueue: ScreenshotQueue | null;
  readonly workspaceId: string;
  private readonly followUpAfterDays: number;
  private readonly now: () => number;

  constructor(
    readonly db: Db,
    private readonly opts: OfferdeskOptions = {},
  ) {
    this.workspaceId = opts.workspaceId ?? 'local';
    this.followUpAfterDays = opts.followUpAfterDays ?? 7;
    this.now = opts.now ?? Date.now;
    this.profile = new ProfessionalProfile(db, this.workspaceId, this.now);
    this.events = new EventLog(db, this.workspaceId);
    this.companies = new Companies(db, this.workspaceId, this.now);
    this.connections = new Connections(db, this.workspaceId, this.now);
    this.views = new Views(db, this.workspaceId, this.now);
    this.documents = new Documents(db, this.workspaceId, this.events, opts.files ?? null, this.now);
    this.emails = new Emails(db, this.workspaceId);
    this.viewSheets = new ViewSheets(db, this.workspaceId);
    this.screenshotQueue = opts.files
      ? new ScreenshotQueue(db, this.workspaceId, opts.files, this.now)
      : null;
    this.google = new GoogleService(
      opts.google ?? null,
      opts.credentials ?? null,
      this.connections,
      this.workspaceId,
      opts.fetch ?? ((...args) => fetch(...args)),
      this.now,
    );
  }

  /** Open a file path, `:memory:`, or a `libsql://` URL (with its token). */
  static async open(
    location: string,
    opts?: OfferdeskOptions & { authToken?: string },
  ): Promise<Offerdesk> {
    return new Offerdesk(await openDb(location, opts?.authToken), opts);
  }

  /**
   * Open what the config and environment describe: the database, file storage
   * (ADR 0006), the credential store and the Google client (ADR 0007). The
   * one place the servers and CLI turn environment into wiring.
   */
  static async fromConfig(
    cfg: OfferdeskConfig,
    opts: OfferdeskOptions = {},
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<Offerdesk> {
    const db = await openDb(cfg.dbUrl, cfg.dbAuthToken);
    return new Offerdesk(db, {
      followUpAfterDays: cfg.followUpAfterDays,
      files: fileStoreFromEnv(cfg, env),
      credentials: credentialStoreFromEnv(db, cfg, env),
      google: googleConfigFromEnv(env),
      postingReader: postingReaderFromEnv(env),
      ...opts,
    });
  }

  /**
   * The same service scoped to another workspace, sharing the connection. A
   * hosted server makes one per request from the signed-in user (ADR 0005).
   */
  forWorkspace(workspaceId: string): Offerdesk {
    return new Offerdesk(this.db, { ...this.opts, workspaceId });
  }

  close(): void {
    this.db.close();
  }

  // ── companies ────────────────────────────────────────────────────────────

  /** Every known company with what's derived from its applications and people (ADR 0011). */
  async listCompanies(): Promise<CompanySummary[]> {
    return this.companies.list(await this.snapshot());
  }

  /** A company by id or name, with its applications and people. */
  async getCompany(idOrName: string): Promise<CompanyDetail> {
    return this.companies.get(idOrName, await this.snapshot());
  }

  /** Put a company on the target list (creating it if new), with any research given. */
  async addCompany(input: NewCompany): Promise<CompanyDetail> {
    return this.getCompany(await this.companies.add(input));
  }

  async updateCompany(idOrName: string, patch: CompanyProfilePatch): Promise<CompanyDetail> {
    return this.getCompany(await this.companies.update(idOrName, patch));
  }

  /** Everything needed to apply to a company in one read: research, history, people, highlights. */
  async companyContext(idOrName: string): Promise<CompanyContext> {
    const [facts, profile] = await Promise.all([this.snapshot(), this.profile.state()]);
    return this.companies.context(idOrName, facts, profile.entries);
  }

  private companyId(name: string, at: number): Promise<string> {
    return this.companies.idFor(name, at);
  }

  // ── applications ─────────────────────────────────────────────────────────

  async addApplication(
    input: NewApplication,
    opts: { source?: EventSource } = {},
  ): Promise<Application> {
    const a = NewApplication.parse(input);
    const at = a.at ?? this.now();
    const id = randomUUID();
    await this.db.transaction(async () => {
      const companyId = await this.companyId(a.company, at);
      await this.db.run(
        `INSERT INTO applications
           (id, workspace_id, company_id, role, posting_url, location, season, deadline, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        this.workspaceId,
        companyId,
        a.role,
        a.postingUrl ?? null,
        a.location ?? null,
        a.season ?? null,
        a.deadline ?? null,
        a.source ?? null,
        at,
      );
      await this.events.append({
        kind: 'application.created',
        applicationId: id,
        payload: { status: a.status },
        ts: at,
        source: opts.source,
      });
    });
    return this.getApplication(id);
  }

  /**
   * Add a posting read off a page — by Vesper looking at the screen, or any
   * other capture. Returns the existing application instead of a duplicate
   * when the posting URL, or the company and role, are already tracked.
   */
  async capturePosting(
    input: CapturePosting,
  ): Promise<{ application: Application; duplicate: boolean }> {
    const c = CapturePosting.parse(input);
    return this.db.transaction(async () => {
      const existing = await this.findExisting(c.company, c.role, c.postingUrl ?? null);
      if (existing) return { application: existing, duplicate: true };

      const at = this.now();
      const app = await this.addApplication(
        {
          company: c.company,
          role: c.role,
          location: c.location,
          deadline: c.deadline,
          postingUrl: c.postingUrl,
          source: c.source,
          season: c.season,
          at,
        },
        { source: c.capturedBy },
      );
      if (c.postingText || c.pay || c.postingUrl) {
        await this.events.append({
          kind: 'posting.captured',
          applicationId: app.id,
          payload: {
            text: c.postingText ?? undefined,
            url: c.postingUrl ?? undefined,
            pay: c.pay ?? undefined,
          },
          ts: at,
          source: c.capturedBy,
        });
      }
      if (c.flagToStart) {
        await this.events.append({
          kind: 'application.flagged',
          applicationId: app.id,
          payload: { flag: 'start', reason: c.source ? `Captured from ${c.source}` : undefined },
          ts: at,
          source: c.capturedBy,
        });
      }
      return { application: await this.getApplication(app.id), duplicate: false };
    });
  }

  /**
   * Where screenshots get read: `here` when this process can read them itself
   * (ADR 0008), `queue` when it can only hold them for the owner's reader
   * (ADR 0009), or null when neither.
   */
  get screenshotMode(): ScreenshotMode | null {
    if (this.opts.postingReader) return 'here';
    return this.screenshotQueue ? 'queue' : null;
  }

  /**
   * Start reading a posting out of screenshots. Read here, the result comes
   * back done; otherwise it's queued for the owner's reader, to poll with
   * `screenshotRead`. Either way nothing is saved until the user confirms.
   */
  async startScreenshotRead(input: ReadScreenshots): Promise<ScreenshotRead> {
    const { images } = ReadScreenshots.parse(input);
    if (this.screenshotMode === 'here') {
      const { draft, duplicateOf } = await this.readPostingScreenshots({ images });
      return { id: null, status: 'done', draft, duplicateOf, error: null, readerSeenAt: null };
    }
    const queue = this.requireScreenshotQueue();
    return this.withDuplicate(await queue.enqueue(images, isoDate(this.now())));
  }

  /** A queued reading, with the application it matches once it's read. */
  async screenshotRead(id: string): Promise<ScreenshotRead> {
    return this.withDuplicate(await this.requireScreenshotQueue().get(id));
  }

  async cancelScreenshotRead(id: string): Promise<void> {
    await this.requireScreenshotQueue().cancel(id);
  }

  /**
   * The reader's one step (ADR 0009): claim the oldest queued reading, read it
   * with this process's reader, record the draft. Null when nothing is waiting.
   */
  async readQueuedScreenshots(): Promise<{ id: string; status: 'done' | 'failed' } | null> {
    const reader = this.opts.postingReader;
    if (!reader) throw new UnavailableError('this process has no screenshot reader');
    const queue = this.requireScreenshotQueue();
    const job = await queue.claim();
    if (!job) return null;
    try {
      await queue.complete(job.id, await reader.read(job.images, job.today));
      return { id: job.id, status: 'done' };
    } catch (err) {
      await queue.fail(job.id, (err as Error).message);
      return { id: job.id, status: 'failed' };
    }
  }

  private requireScreenshotQueue(): ScreenshotQueue {
    if (!this.screenshotQueue) {
      throw new UnavailableError(
        'reading screenshots needs the server running on your computer, signed in to Claude Code',
      );
    }
    return this.screenshotQueue;
  }

  private async withDuplicate(read: {
    id: string;
    status: ScreenshotRead['status'];
    draft: PostingDraft | null;
    error: string | null;
  }): Promise<ScreenshotRead> {
    const d = read.draft;
    const duplicateOf =
      d?.isPosting && d.company && d.role
        ? await this.findExisting(d.company, d.role, d.postingUrl ?? null)
        : null;
    const waiting = read.status === 'queued' || read.status === 'reading';
    return {
      ...read,
      duplicateOf,
      readerSeenAt: waiting ? await this.requireScreenshotQueue().readerSeenAt() : null,
    };
  }

  /**
   * Read a posting out of screenshots in this process and suggest the fields
   * (ADR 0008). Writes nothing: the user checks the draft and saves it with
   * `capturePosting`. `duplicateOf` is the application it already matches.
   */
  async readPostingScreenshots(
    input: ReadScreenshots,
  ): Promise<{ draft: PostingDraft; duplicateOf: Application | null }> {
    const reader = this.opts.postingReader;
    if (!reader) {
      throw new UnavailableError(
        'reading screenshots needs the server running on your computer, signed in to Claude Code',
      );
    }
    const { images } = ReadScreenshots.parse(input);
    const draft = await reader.read(images, isoDate(this.now()));
    const duplicateOf =
      draft.isPosting && draft.company && draft.role
        ? await this.findExisting(draft.company, draft.role, draft.postingUrl ?? null)
        : null;
    return { draft, duplicateOf };
  }

  async flag(id: string, flag: Flag, reason?: string): Promise<Application> {
    const app = await this.getApplication(id);
    if (!app.flags.includes(flag)) {
      await this.events.append({
        kind: 'application.flagged',
        applicationId: id,
        payload: { flag, reason },
        ts: this.now(),
      });
    }
    return this.getApplication(id);
  }

  async unflag(id: string, flag: Flag): Promise<Application> {
    const app = await this.getApplication(id);
    if (app.flags.includes(flag)) {
      await this.events.append({
        kind: 'application.unflagged',
        applicationId: id,
        payload: { flag },
        ts: this.now(),
      });
    }
    return this.getApplication(id);
  }

  /** Flagged "get started": soonest deadline first, undated ones after, newest first. */
  async toStart(): Promise<Application[]> {
    return toStartOf(await this.listApplications());
  }

  private async findExisting(
    company: string,
    role: string,
    url: string | null,
  ): Promise<Application | null> {
    const apps = await this.listApplications();
    if (url) {
      const key = normalizeUrl(url);
      const byUrl = apps.find((a) => a.postingUrl && normalizeUrl(a.postingUrl) === key);
      if (byUrl) return byUrl;
    }
    const same = (x: string, y: string) => x.trim().toLowerCase() === y.trim().toLowerCase();
    return apps.find((a) => same(a.companyName, company) && same(a.role, role)) ?? null;
  }

  async updateApplication(id: string, patch: ApplicationPatch): Promise<Application> {
    const p = ApplicationPatch.parse(patch);
    const columns: Record<keyof typeof p, string> = {
      role: 'role',
      postingUrl: 'posting_url',
      location: 'location',
      season: 'season',
      deadline: 'deadline',
      source: 'source',
    };
    const sets: string[] = [];
    const values: (string | null)[] = [];
    for (const [key, col] of Object.entries(columns) as [keyof typeof p, string][]) {
      if (p[key] === undefined) continue;
      sets.push(`${col} = ?`);
      values.push(p[key] ?? null);
    }
    await this.requireApplication(id);
    if (sets.length > 0) {
      await this.db.run(
        `UPDATE applications SET ${sets.join(', ')} WHERE id = ? AND workspace_id = ?`,
        ...values,
        id,
        this.workspaceId,
      );
    }
    return this.getApplication(id);
  }

  async listApplications(): Promise<Application[]> {
    return (await this.snapshot()).applications;
  }

  async getApplication(id: string): Promise<Application> {
    const row = await this.requireApplication(id);
    return toApplication(row, await this.events.forApplication(id));
  }

  async getApplicationDetail(id: string): Promise<ApplicationDetail> {
    const row = await this.requireApplication(id);
    const timeline = await this.events.forApplication(id);
    const contactIds = new Set(timeline.map((e) => e.contactId).filter((c): c is string => !!c));
    const companyContacts = (await this.listContacts()).filter(
      (c) => c.companyId === row.company_id || contactIds.has(c.id),
    );
    return {
      ...toApplication(row, timeline),
      timeline,
      contacts: companyContacts,
      documents: await this.documents.attachedTo(id, timeline),
    };
  }

  async setStatus(id: string, to: Status, at?: number): Promise<Application> {
    const current = await this.getApplication(id);
    if (current.status !== to) {
      await this.events.append({
        kind: 'status.changed',
        applicationId: id,
        payload: { from: current.status, to },
        ts: at ?? this.now(),
      });
    }
    return this.getApplication(id);
  }

  async addNote(applicationId: string, text: string, at?: number): Promise<AnyEvent> {
    await this.requireApplication(applicationId);
    return (await this.events.append({
      kind: 'note.added',
      applicationId,
      payload: { text },
      ts: at ?? this.now(),
    })) as AnyEvent;
  }

  async scheduleInterview(
    applicationId: string,
    payload: EventPayload<'interview.scheduled'>,
    at?: number,
  ): Promise<AnyEvent> {
    await this.requireApplication(applicationId);
    return (await this.events.append({
      kind: 'interview.scheduled',
      applicationId,
      payload,
      ts: at ?? this.now(),
    })) as AnyEvent;
  }

  /** Applications with a deadline in the next `days` days that are still only saved. */
  async upcomingDeadlines(days = 14): Promise<Application[]> {
    return this.deadlinesOf(await this.listApplications(), days);
  }

  // ── documents ────────────────────────────────────────────────────────────

  /**
   * Attach a document to an application, pinned to a version (the latest by
   * default). Attaching the same version again is a no-op; another version
   * re-pins it.
   */
  async attachDocument(
    applicationId: string,
    documentId: string,
    opts: { versionId?: string; source?: EventSource } = {},
  ): Promise<Application> {
    await this.requireApplication(applicationId);
    const doc = await this.documents.get(documentId);
    const version = opts.versionId
      ? doc.versions.find((v) => v.id === opts.versionId)
      : doc.versions[0];
    if (!version) throw new NotFoundError('document version', opts.versionId ?? documentId);
    const current = foldAttachments(await this.events.forApplication(applicationId))
      .get(applicationId)
      ?.get(documentId);
    if (current?.versionId !== version.id) {
      await this.events.append({
        kind: 'document.attached',
        applicationId,
        payload: { documentId, kind: doc.kind, versionId: version.id },
        ts: this.now(),
        source: opts.source,
      });
    }
    return this.getApplication(applicationId);
  }

  async detachDocument(applicationId: string, documentId: string): Promise<Application> {
    const timeline = await this.events.forApplication(applicationId);
    await this.requireApplication(applicationId);
    if (foldAttachments(timeline).get(applicationId)?.has(documentId)) {
      await this.events.append({
        kind: 'document.detached',
        applicationId,
        payload: { documentId },
        ts: this.now(),
      });
    }
    return this.getApplication(applicationId);
  }

  // ── contacts & outreach ──────────────────────────────────────────────────

  async addContact(input: NewContact): Promise<Contact> {
    const c = NewContact.parse(input);
    const at = this.now();
    const id = randomUUID();
    await this.db.transaction(async () => {
      const companyId = c.company ? await this.companyId(c.company, at) : null;
      await this.db.run(
        `INSERT INTO contacts
           (id, workspace_id, company_id, name, title, email, linkedin, how_met, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        this.workspaceId,
        companyId,
        c.name,
        c.title ?? null,
        c.email ?? null,
        c.linkedin ?? null,
        c.howMet ?? null,
        at,
      );
    });
    return this.getContact(id);
  }

  async listContacts(): Promise<Contact[]> {
    return (await this.snapshot()).contacts;
  }

  async getContactDetail(id: string): Promise<ContactDetail> {
    return { ...(await this.getContact(id)), timeline: await this.events.forContact(id) };
  }

  async getContact(id: string): Promise<Contact> {
    const row = await this.db.get<ContactRow>(
      `${CONTACT_SELECT} AND c.id = ?`,
      this.workspaceId,
      id,
    );
    if (!row) throw new NotFoundError('contact', id);
    return toContact(row, await this.events.forContact(id));
  }

  async logOutreach(input: {
    contactId?: string | null;
    applicationId?: string | null;
    channel: EventPayload<'outreach.sent'>['channel'];
    summary?: string;
    at?: number;
  }): Promise<AnyEvent> {
    await this.assertTarget(input);
    return (await this.events.append({
      kind: 'outreach.sent',
      contactId: input.contactId ?? null,
      applicationId: input.applicationId ?? null,
      payload: { channel: input.channel, summary: input.summary },
      ts: input.at ?? this.now(),
    })) as AnyEvent;
  }

  async logResponse(input: {
    contactId?: string | null;
    applicationId?: string | null;
    channel: EventPayload<'response.received'>['channel'];
    summary?: string;
    at?: number;
  }): Promise<AnyEvent> {
    await this.assertTarget(input);
    return (await this.events.append({
      kind: 'response.received',
      contactId: input.contactId ?? null,
      applicationId: input.applicationId ?? null,
      payload: { channel: input.channel, summary: input.summary },
      ts: input.at ?? this.now(),
    })) as AnyEvent;
  }

  // ── sent emails (ADR 0012) ───────────────────────────────────────────────

  /**
   * Keep an email the user sent. In one step: find or add the person it went
   * to, store the text, and log the outreach unless it's already on record.
   * Saving the same message again (by `externalId`) returns the first copy.
   */
  async saveEmail(input: NewSentEmail): Promise<{ email: SentEmail; created: boolean }> {
    const e = NewSentEmail.parse(input);
    return this.db.transaction(async () => {
      const existing = e.externalId ? await this.emails.byExternalId(e.externalId) : null;
      if (existing) return { email: existing, created: false };

      const now = this.now();
      const sentAt = e.sentAt ?? now;
      const contactId = await this.emailContact(e);
      const id = await this.emails.insert({
        contactId,
        to: e.to,
        cc: e.cc,
        subject: e.subject,
        body: unwrapText(e.body),
        sentAt,
        externalId: e.externalId ?? null,
        createdAt: now,
      });
      if (contactId && e.logOutreach) {
        const logged = (await this.events.forContact(contactId)).some(
          (ev) =>
            ev.kind === 'outreach.sent' &&
            ev.payload.channel === 'email' &&
            Math.abs(ev.ts - sentAt) < 60_000,
        );
        if (!logged) {
          await this.logOutreach({
            contactId,
            channel: 'email',
            summary: e.subject || undefined,
            at: sentAt,
          });
        }
      }
      return { email: await this.emails.get(id), created: true };
    });
  }

  /** The person an email went to: the one given, else by address, else a new one. */
  private async emailContact(e: {
    to: string;
    contactId?: string | null;
    person?: Omit<NewContact, 'email'> | null;
  }): Promise<string | null> {
    if (e.contactId) {
      const contact = await this.getContact(e.contactId);
      // Now we know their address; never overwrite one that's already there.
      if (!contact.email) {
        await this.db.run(
          'UPDATE contacts SET email = ? WHERE workspace_id = ? AND id = ?',
          e.to,
          this.workspaceId,
          contact.id,
        );
      }
      return contact.id;
    }
    const known = await this.db.get<{ id: string }>(
      'SELECT id FROM contacts WHERE workspace_id = ? AND email = ? COLLATE NOCASE',
      this.workspaceId,
      e.to,
    );
    if (known) return known.id;
    return e.person ? (await this.addContact({ ...e.person, email: e.to })).id : null;
  }

  // ── dashboard reads ──────────────────────────────────────────────────────

  async followUps(): Promise<FollowUp[]> {
    return this.followUpsOf(await this.events.all());
  }

  async stats(): Promise<PipelineStats> {
    return statsOf(await this.events.all());
  }

  recentActivity(limit = 20): Promise<AnyEvent[]> {
    return this.events.recent(limit);
  }

  /** Everything the home screen needs, resolved to display names, from one snapshot. */
  async dashboard(opts: { deadlineDays?: number; recentLimit?: number } = {}): Promise<Dashboard> {
    const { events, applications, contacts } = await this.snapshot();
    const apps = new Map(applications.map((a) => [a.id, a]));
    const people = new Map(contacts.map((c) => [c.id, c]));
    const appRef = (id: string | null) => {
      const a = id ? apps.get(id) : undefined;
      return a ? { id: a.id, label: `${a.companyName} — ${a.role}` } : null;
    };
    const contactRef = (id: string | null) => {
      const c = id ? people.get(id) : undefined;
      return c ? { id: c.id, name: c.name, companyName: c.companyName } : null;
    };
    const toStart = toStartOf(applications);
    const flagged = new Set(toStart.map((a) => a.id));
    const recentLimit = opts.recentLimit ?? 15;
    // Newest first, the same order as EventLog.recent().
    const recent = [...events].sort((a, b) => b.ts - a.ts || b.seq - a.seq);
    return {
      stats: statsOf(events),
      toStart,
      followUps: this.followUpsOf(events).map((f) => ({
        ...f,
        application: appRef(f.applicationId),
        contact: contactRef(f.contactId),
      })),
      // Flagged postings already show their deadline under "Get started".
      deadlines: this.deadlinesOf(applications, opts.deadlineDays ?? 14).filter(
        (a) => !flagged.has(a.id),
      ),
      recent: recent
        .slice(0, recentLimit + 10)
        .filter((e, _i, all) => !isCaptureDetail(e, all))
        .slice(0, recentLimit)
        .map((event) => {
          const c = contactRef(event.contactId);
          return {
            event,
            application: appRef(event.applicationId),
            contact: c ? { id: c.id, name: c.name } : null,
          };
        }),
    };
  }

  // ── reports & exports ────────────────────────────────────────────────────

  /** Rows for a table view. Exports render this same object, so they match the screen. */
  async report(input: ReportInput = {}): Promise<Report> {
    const view =
      input.viewId || !input.spec ? await this.views.get(input.viewId ?? DEFAULT_VIEW_ID) : null;
    const spec = input.spec ? ViewSpec.parse(input.spec) : (view as NonNullable<typeof view>).spec;
    const now = this.now();
    const { columns, rows } = runView(spec, reportFacts(await this.snapshot(), now), now);
    return {
      view: view ? { id: view.id, name: view.name, builtIn: view.builtIn } : null,
      spec,
      columns,
      rows,
      generatedAt: now,
    };
  }

  async exportCsv(input: ReportInput = {}): Promise<string> {
    return toCsv(await this.report(input));
  }

  async exportXlsx(input: ReportInput = {}): Promise<Buffer> {
    return toXlsx(await this.report(input));
  }

  /** A view's Google Sheet and how stale it is, or null if it was never pushed. */
  async viewSheet(viewId: string): Promise<ViewSheet | null> {
    await this.views.get(viewId);
    return this.viewSheets.get(viewId);
  }

  /**
   * Push a saved view (or preset) to its Google Sheet, creating the sheet in
   * the `OfferDesk` Drive folder the first time, or again if it was deleted.
   * On demand only: a sheet is a snapshot with a "changes since" count
   * (ADR 0007 amendment).
   */
  async pushViewToSheet(viewId: string): Promise<ViewSheet & { rows: number; created: boolean }> {
    const view = await this.views.get(viewId);
    const sheets = this.google.sheets();
    // Read the seq before the rows, so a change landing mid-push counts as "since".
    const seq = await this.viewSheets.latestSeq();
    const report = await this.report({ viewId });
    const linked = await this.viewSheets.get(viewId);
    const existing = linked ? await sheets.find(linked.spreadsheetId) : null;
    const target = existing ?? (await sheets.create(`OfferDesk · ${view.name}`));
    await sheets.write(target.spreadsheetId, report);
    await this.viewSheets.save(viewId, target, this.now(), seq);
    const saved = (await this.viewSheets.get(viewId)) as ViewSheet;
    return { ...saved, rows: report.rows.length, created: existing === null };
  }

  /**
   * Bring picked Drive files into the documents library (ADR 0007). A file
   * seen before adds a version to its document only if its bytes changed; a
   * new one becomes a document, its kind guessed from the name unless given.
   * With an application, each document is attached to it (latest version).
   */
  async importFromDrive(input: {
    fileIds: string[];
    kind?: DocumentKind;
    applicationId?: string;
  }): Promise<DriveImport[]> {
    if (input.applicationId) await this.requireApplication(input.applicationId);
    const drive = this.google.drive();
    const results: DriveImport[] = [];
    for (const fileId of new Set(input.fileIds)) {
      const file = await drive.download(fileId);
      const meta = {
        filename: file.filename,
        contentType: file.contentType,
        source: 'drive' as const,
        sourceRef: fileId,
      };
      const known = await this.documents.findBySource('drive', fileId);
      let document: Document;
      let outcome: DriveImport['outcome'];
      if (!known) {
        const name = file.filename.replace(/\.[^.]+$/, '').trim() || file.filename;
        document = await this.documents.create(
          { name, kind: input.kind ?? guessKind(file.filename) },
          file.bytes,
          meta,
        );
        outcome = 'created';
      } else if (known.versions[0]?.sha256 === sha256(file.bytes)) {
        document = known;
        outcome = 'unchanged';
      } else {
        document = await this.documents.addVersion(known.id, file.bytes, meta);
        outcome = 'new-version';
      }
      if (input.applicationId) {
        await this.attachDocument(input.applicationId, document.id, { source: 'drive' });
      }
      results.push({ fileId, outcome, document });
    }
    return results;
  }

  /**
   * Copy a version into the `OfferDesk` Drive folder. Saving the same version
   * again returns the existing copy rather than a duplicate.
   */
  async saveVersionToDrive(versionId: string): Promise<{ url: string; created: boolean }> {
    const { version, bytes } = await this.documents.read(versionId);
    const doc = await this.documents.get(version.documentId);
    const drive = this.google.drive();
    const existing = await drive.findCopy(versionId);
    if (existing) return { url: existing.url, created: false };
    const ext = version.filename.match(/\.[^.]+$/)?.[0] ?? '';
    const copy = await drive.upload({
      versionId,
      name: `${doc.name} (v${version.version})${ext}`,
      contentType: version.contentType,
      bytes,
    });
    return { url: copy.url, created: true };
  }

  /** Stop pushing a view. The spreadsheet stays in Drive. */
  async unlinkViewSheet(viewId: string): Promise<void> {
    await this.views.get(viewId);
    await this.viewSheets.remove(viewId);
  }

  // ── helpers ──────────────────────────────────────────────────────────────

  private async snapshot(): Promise<Snapshot> {
    const [appRows, contactRows, events] = await Promise.all([
      this.db.all<ApplicationRow>(
        `${APPLICATION_SELECT} ORDER BY a.created_at DESC`,
        this.workspaceId,
      ),
      this.db.all<ContactRow>(`${CONTACT_SELECT} ORDER BY c.name`, this.workspaceId),
      this.events.all(),
    ]);
    const byApp = groupBy(events, (e) => e.applicationId);
    const byContact = groupBy(events, (e) => e.contactId);
    return {
      events,
      applications: appRows.map((row) => toApplication(row, byApp.get(row.id) ?? [])),
      contacts: contactRows.map((row) => toContact(row, byContact.get(row.id) ?? [])),
    };
  }

  private followUpsOf(events: readonly AnyEvent[]): FollowUp[] {
    return followUpsDue(events, { now: this.now(), afterDays: this.followUpAfterDays });
  }

  private deadlinesOf(apps: readonly Application[], days: number): Application[] {
    const today = isoDate(this.now());
    const until = isoDate(this.now() + days * 86_400_000);
    return apps
      .filter(
        (a) => a.deadline && a.deadline >= today && a.deadline <= until && a.status === 'saved',
      )
      .sort((a, b) => (a.deadline ?? '').localeCompare(b.deadline ?? ''));
  }

  private async requireApplication(id: string): Promise<ApplicationRow> {
    const row = await this.db.get<ApplicationRow>(
      `${APPLICATION_SELECT} AND a.id = ?`,
      this.workspaceId,
      id,
    );
    if (!row) throw new NotFoundError('application', id);
    return row;
  }

  private async assertTarget(input: {
    contactId?: string | null;
    applicationId?: string | null;
  }): Promise<void> {
    if (!input.contactId && !input.applicationId) {
      throw new Error('outreach and responses need a contactId, an applicationId, or both');
    }
    if (input.contactId) await this.getContact(input.contactId);
    if (input.applicationId) await this.requireApplication(input.applicationId);
  }
}

const APPLICATION_SELECT = `
  SELECT a.*, co.name AS company_name
  FROM applications a JOIN companies co ON co.id = a.company_id
  WHERE a.workspace_id = ?`;

const CONTACT_SELECT = `
  SELECT c.*, co.name AS company_name
  FROM contacts c LEFT JOIN companies co ON co.id = c.company_id
  WHERE c.workspace_id = ?`;

function statsOf(events: readonly AnyEvent[]): PipelineStats {
  const byApp = groupBy(events, (e) => e.applicationId);
  return pipelineStats([...byApp.values()].map(foldApplication));
}

function toStartOf(apps: readonly Application[]): Application[] {
  return apps
    .filter((a) => a.flags.includes('start'))
    .sort((a, b) => {
      if (a.deadline && b.deadline) return a.deadline.localeCompare(b.deadline);
      if (a.deadline) return -1;
      if (b.deadline) return 1;
      return b.createdAt - a.createdAt;
    });
}

function reportFacts({ events, applications, contacts }: Snapshot, now: number): RowFacts[] {
  const byApp = groupBy(events, (e) => e.applicationId);
  const byContact = groupBy(events, (e) => e.contactId);
  return applications.map((app) => {
    const evs = byApp.get(app.id) ?? [];
    // Same people as the application page: everyone at the company, plus anyone it mentions.
    const linked = new Set(evs.map((e) => e.contactId));
    const people = contacts.filter((c) => c.companyId === app.companyId || linked.has(c.id));
    const peopleEvents = people.flatMap((p) => byContact.get(p.id) ?? []);
    return rowFacts(app, evs, people, peopleEvents, now);
  });
}

function toApplication(row: ApplicationRow, events: readonly AnyEvent[]): Application {
  const h = foldApplication(events);
  return {
    id: row.id,
    companyId: row.company_id,
    companyName: row.company_name,
    role: row.role,
    postingUrl: row.posting_url,
    location: row.location,
    season: row.season,
    deadline: row.deadline,
    source: row.source,
    createdAt: row.created_at,
    status: h.status,
    lastActivityAt: Math.max(h.lastActivityAt, row.created_at),
    flags: [...h.flags],
    addedBy: h.addedBy,
  };
}

function toContact(row: ContactRow, events: readonly AnyEvent[]): Contact {
  const touches = events.filter(
    (e) => e.kind === 'outreach.sent' || e.kind === 'response.received',
  );
  return {
    id: row.id,
    companyId: row.company_id,
    companyName: row.company_name,
    name: row.name,
    title: row.title,
    email: row.email,
    linkedin: row.linkedin,
    howMet: row.how_met,
    createdAt: row.created_at,
    lastTouchedAt: touches.length ? Math.max(...touches.map((e) => e.ts)) : null,
  };
}

/**
 * A capture writes created + posting.captured + flagged at one instant. The
 * feed shows it once; the timeline on the application page keeps all three.
 */
function isCaptureDetail(e: AnyEvent, all: readonly AnyEvent[]): boolean {
  if (e.kind !== 'posting.captured' && e.kind !== 'application.flagged') return false;
  return all.some(
    (o) => o.kind === 'application.created' && o.applicationId === e.applicationId && o.ts === e.ts,
  );
}

/** Compare posting links without tracking parameters, fragments or trailing slashes. */
export function normalizeUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host.replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}`.toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}
