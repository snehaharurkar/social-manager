const db = require('../server/db');
const query = vi.spyOn(db, 'query');
const queryOne = vi.spyOn(db, 'queryOne');
const execute = vi.spyOn(db, 'execute');
const getSetting = vi.spyOn(db, 'getSetting');
const emailContacts = require('../server/services/emailContacts');
const filterContactsBySegment = vi.spyOn(emailContacts, 'filterContactsBySegment');
const isEmailSuppressed = vi.spyOn(emailContacts, 'isEmailSuppressed');
const emailService = require('../server/services/emailService');
const sendEmailMessage = vi.spyOn(emailService, 'sendEmailMessage');
const resolveEmailAccount = vi.spyOn(emailService, 'resolveEmailAccount');
const logEmailAudit = vi.spyOn(emailService, 'logEmailAudit');
const queue = require('../server/jobs/boss');
const enqueueJob = vi.spyOn(queue, 'enqueueJob');
const { QUEUES } = require('../server/jobs/queues');
const emailCampaigns = require('../server/services/emailCampaigns');

const WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';
const CAMPAIGN = {
  id: 21,
  workspace_id: WORKSPACE_ID,
  name: 'Course update',
  account_id: 'email-account-1',
  subject: 'Update',
  body_html: '<p>Hello</p>',
  exclude_unsubscribed: true,
  track_opens: false,
  track_clicks: false,
  repeat_interval: 'none',
  status: 'running'
};

describe('email campaign recipient preparation and batch dispatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    query.mockResolvedValue([]);
    execute.mockResolvedValue({ rowCount: 1 });
    getSetting.mockResolvedValue('');
    filterContactsBySegment.mockResolvedValue([]);
    isEmailSuppressed.mockResolvedValue(false);
    resolveEmailAccount.mockResolvedValue({ id: 'email-account-1', workspace_id: WORKSPACE_ID });
    sendEmailMessage.mockResolvedValue({ message: { id: 77 }, trackingToken: 'tracking-77' });
    logEmailAudit.mockResolvedValue(undefined);
    enqueueJob.mockResolvedValue('next-batch-job');
  });

  it('treats an explicit empty selection as empty and never expands it to the whole audience', async () => {
    queryOne.mockImplementation(async (sql) => {
      if (sql.includes('FROM email_campaigns')) return CAMPAIGN;
      if (sql.includes('COUNT(*)::int AS c')) return { c: 0 };
      return null;
    });

    const result = await emailCampaigns.prepareCampaignRecipients(21, [], WORKSPACE_ID);

    expect(result.totalRecipients).toBe(0);
    expect(filterContactsBySegment).not.toHaveBeenCalled();
    expect(queryOne.mock.calls.some(([sql]) => sql.includes('FROM email_contacts'))).toBe(false);
    expect(execute.mock.calls.some(([sql, params]) => sql.includes('DELETE FROM email_campaign_recipients') && params[2].length === 0)).toBe(true);
  });

  it('deduplicates addresses, rejects invalid ones, and records suppressed recipients without queueing them', async () => {
    const inserts = [];
    queryOne.mockImplementation(async (sql) => {
      if (sql.includes('FROM email_campaigns')) return CAMPAIGN;
      if (sql.includes('FROM email_contacts')) return null;
      if (sql.includes('COUNT(*)::int AS c')) return { c: inserts.length };
      return null;
    });
    execute.mockImplementation(async (sql, params = []) => {
      if (sql.includes('INSERT INTO email_campaign_recipients')) {
        inserts.push({
          email: params[3],
          status: sql.includes("VALUES ($1, $2, $3, $4, $5::jsonb, 'suppressed', $6)") ? 'suppressed' : 'pending'
        });
      }
      return { rowCount: 1 };
    });
    isEmailSuppressed.mockImplementation(async (email) => email === 'blocked@example.com' ? { reason: 'unsubscribed' } : false);

    await emailCampaigns.prepareCampaignRecipients(21, [
      { email: ' person@example.com ', name: 'Person' },
      { email: 'person@example.com', name: 'Duplicate' },
      { email: 'bad-address' },
      { email: 'blocked@example.com' }
    ], WORKSPACE_ID);

    expect(inserts).toEqual([
      { email: 'person@example.com', status: 'pending' },
      { email: 'blocked@example.com', status: 'suppressed' }
    ]);
  });

  it('claims one bounded batch atomically and queues remaining recipients after the configured delay', async () => {
    const claimedRecipient = {
      id: 101,
      email: 'person@example.com',
      contact_id: null,
      variables_json: '{}'
    };
    query.mockImplementation(async (sql) => {
      if (sql.includes('WITH claimed AS')) return [claimedRecipient];
      return [];
    });
    queryOne.mockImplementation(async (sql) => {
      if (sql.includes('SELECT status FROM email_campaigns')) return { status: 'running' };
      if (sql.includes('SELECT COUNT(*)::int as c FROM email_campaign_recipients') && sql.includes("status = 'pending'")) return { c: 1 };
      if (sql.includes("status = 'sending'")) return { c: 0 };
      if (sql.includes('SUM(CASE WHEN status =')) {
        return { total: 2, sent: 1, failed: 0, bounced: 0, opens: 0, clicks: 0, replies: 0 };
      }
      if (sql.includes('FROM email_campaigns')) return CAMPAIGN;
      return null;
    });
    getSetting.mockImplementation(async (key) => key === 'EMAIL_CAMPAIGN_BATCH_SIZE' ? '1' : '5');

    const result = await emailCampaigns.runCampaignDispatch(21, { workspaceId: WORKSPACE_ID });

    expect(result.pendingLeft).toBe(1);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FOR UPDATE SKIP LOCKED'), expect.arrayContaining([21, WORKSPACE_ID, 'pending', 1]));
    expect(sendEmailMessage).toHaveBeenCalledTimes(1);
    expect(enqueueJob).toHaveBeenCalledWith(
      QUEUES.EMAIL_CAMPAIGN,
      expect.objectContaining({ campaignId: 21, batchSize: 1, workspaceId: WORKSPACE_ID }),
      expect.objectContaining({ singletonKey: 'email-campaign-21-pending-1', startAfter: expect.any(Date) })
    );
  });
});
