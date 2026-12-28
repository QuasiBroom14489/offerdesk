import { randomUUID } from 'node:crypto';
import type { SentEmail } from '@offerdesk/shared';
import type { Db } from './db.js';
import { NotFoundError } from './errors.js';

interface EmailRow {
  id: string;
  contact_id: string | null;
  contact_name: string | null;
  company_name: string | null;
  to_address: string;
  cc: string;
  subject: string;
  body: string;
  sent_at: number;
  created_at: number;
}

const SELECT = `
  SELECT e.*, c.name AS contact_name, co.name AS company_name
  FROM emails e
  LEFT JOIN contacts c ON c.id = e.contact_id
  LEFT JOIN companies co ON co.id = c.company_id
  WHERE e.workspace_id = ?`;

/**
 * The text of sent emails (ADR 0012). That an email was sent is an
 * `outreach.sent` event; this is only the wording, so it can be deleted.
 */
export class Emails {
  constructor(
    private readonly db: Db,
    private readonly workspaceId: string,
  ) {}

  async list(): Promise<SentEmail[]> {
    const rows = await this.db.all<EmailRow>(`${SELECT} ORDER BY e.sent_at DESC`, this.workspaceId);
    return rows.map(toEmail);
  }

  async get(id: string): Promise<SentEmail> {
    const row = await this.db.get<EmailRow>(`${SELECT} AND e.id = ?`, this.workspaceId, id);
    if (!row) throw new NotFoundError('email', id);
    return toEmail(row);
  }

  async byExternalId(externalId: string): Promise<SentEmail | null> {
    const row = await this.db.get<EmailRow>(
      `${SELECT} AND e.external_id = ?`,
      this.workspaceId,
      externalId,
    );
    return row ? toEmail(row) : null;
  }

  async insert(
    e: Pick<SentEmail, 'contactId' | 'to' | 'cc' | 'subject' | 'body' | 'sentAt' | 'createdAt'> & {
      externalId: string | null;
    },
  ): Promise<string> {
    const id = randomUUID();
    await this.db.run(
      `INSERT INTO emails
         (id, workspace_id, contact_id, to_address, cc, subject, body, sent_at, external_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      this.workspaceId,
      e.contactId,
      e.to,
      JSON.stringify(e.cc),
      e.subject,
      e.body,
      e.sentAt,
      e.externalId,
      e.createdAt,
    );
    return id;
  }

  async remove(id: string): Promise<void> {
    const { changes } = await this.db.run(
      'DELETE FROM emails WHERE workspace_id = ? AND id = ?',
      this.workspaceId,
      id,
    );
    if (changes === 0) throw new NotFoundError('email', id);
  }
}

function toEmail(row: EmailRow): SentEmail {
  return {
    id: row.id,
    contactId: row.contact_id,
    contactName: row.contact_name,
    companyName: row.company_name,
    to: row.to_address,
    cc: JSON.parse(row.cc) as string[],
    subject: row.subject,
    body: row.body,
    sentAt: row.sent_at,
    createdAt: row.created_at,
  };
}
