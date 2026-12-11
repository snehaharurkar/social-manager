const request = require('supertest');
const { resetTestDatabase, createAppAndAdminSession, execute, query } = require('./helpers/testHarness');

describe('Email Module UX Improvements & Bulk/Automation/Account APIs (PostgreSQL)', () => {
  let app;
  let token;
  let workspaceId;

  beforeAll(async () => {
    await resetTestDatabase();
    const session = await createAppAndAdminSession();
    app = session.app;
    token = session.token;
    workspaceId = session.workspaceId;
  }, 30000);

  it('supports bulk delete, partial-failure reporting, bulk status updates, and bulk list add/remove', async () => {
    const createContact = async (email, name) => {
      const res = await request(app)
        .post('/api/email/contacts')
        .set('Authorization', `Bearer ${token}`)
        .send({ email, name, lead_status: 'new' });
      expect(res.status).toBe(200);
      return res.body.contact;
    };

    const c1 = await createContact('bulk1@example.com', 'Bulk One');
    const c2 = await createContact('bulk2@example.com', 'Bulk Two');
    const c3 = await createContact('bulk3@example.com', 'Bulk Three');
    const c4 = await createContact('bulk4@example.com', 'Bulk Four');

    // Bulk status update only updates selected contacts
    const statusRes = await request(app)
      .post('/api/email/contacts/bulk-status')
      .set('Authorization', `Bearer ${token}`)
      .send({ ids: [c1.id, c2.id], lead_status: 'qualified' });
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.updatedCount).toBe(2);

    const dbRowsAfterStatus = await query(
      'SELECT id, lead_status FROM email_contacts WHERE workspace_id = $1 AND id = ANY($2::int[])',
      [workspaceId, [c1.id, c2.id, c3.id, c4.id]]
    );
    const statusMap = Object.fromEntries(dbRowsAfterStatus.map(r => [r.id, r.lead_status]));
    expect(statusMap[c1.id]).toBe('qualified');
    expect(statusMap[c2.id]).toBe('qualified');
    expect(statusMap[c3.id]).toBe('new');
    expect(statusMap[c4.id]).toBe('new');

    // Create list and bulk add / remove
    const listRes = await request(app)
      .post('/api/email/lists')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'VIP Batch', description: 'Bulk test list' });
    expect(listRes.status).toBe(200);
    const listId = listRes.body.list.id;

    const addListRes = await request(app)
      .post('/api/email/contacts/bulk-list')
      .set('Authorization', `Bearer ${token}`)
      .send({ ids: [c1.id, c2.id], listId, action: 'add' });
    expect(addListRes.status).toBe(200);
    expect(addListRes.body.affectedCount).toBe(2);

    const removeListRes = await request(app)
      .post('/api/email/contacts/bulk-list')
      .set('Authorization', `Bearer ${token}`)
      .send({ ids: [c2.id], listId, action: 'remove' });
    expect(removeListRes.status).toBe(200);
    expect(removeListRes.body.affectedCount).toBe(1);

    // Single bulk delete deletes only c1
    const singleDelRes = await request(app)
      .post('/api/email/contacts/bulk-delete')
      .set('Authorization', `Bearer ${token}`)
      .send({ ids: [c1.id] });
    expect(singleDelRes.status).toBe(200);
    expect(singleDelRes.body.deletedIds).toEqual([c1.id]);
    expect(singleDelRes.body.failedCount).toBe(0);

    // Partial failure: c2 exists, 999999 does not -> c2 deleted, 999999 reported in failed, c3 & c4 preserved
    const partialRes = await request(app)
      .post('/api/email/contacts/bulk-delete')
      .set('Authorization', `Bearer ${token}`)
      .send({ ids: [c2.id, 999999] });
    expect(partialRes.status).toBe(200);
    expect(partialRes.body.deletedIds).toEqual([c2.id]);
    expect(partialRes.body.failedCount).toBe(1);
    expect(partialRes.body.failed[0].id).toBe(999999);

    const remaining = await query(
      'SELECT email FROM email_contacts WHERE workspace_id = $1 ORDER BY email ASC',
      [workspaceId]
    );
    expect(remaining.map(r => r.email)).toEqual(['bulk3@example.com', 'bulk4@example.com']);
  });

  it('supports Draft dry-run preview, live test execution, activation, and pausing for workflows', async () => {
    const contactRes = await request(app)
      .post('/api/email/contacts')
      .set('Authorization', `Bearer ${token}`)
      .send({ email: 'workflow-lead@example.com', name: 'Workflow Lead', lead_status: 'new' });
    expect(contactRes.status).toBe(200);

    // Save workflow as Draft (is_active = 0) using Lead Assignment + Follow-up Task nodes
    const saveWfRes = await request(app)
      .post('/api/email/automations')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Lead Assignment Test Flow',
        trigger_type: 'new_lead',
        is_active: 0,
        nodes: [
          { id: 'act1', type: 'assign_contact', label: 'Assign Lead', config: { assignedTo: 'Alice Sales', leadStatus: 'engaged' } },
          { id: 'act2', type: 'create_task', label: 'Create Task', config: { title: 'Follow up with {{name}}', priority: 'high' } }
        ],
        edges: [{ from: 'act1', to: 'act2' }]
      });
    expect(saveWfRes.status).toBe(200);
    const wfId = saveWfRes.body.automation.id;
    expect(saveWfRes.body.automation.is_active).toBe(0);

    // Dry-run preview must NOT increment run_count or mutate contact
    const dryRes = await request(app)
      .post(`/api/email/automations/${wfId}/trigger`)
      .set('Authorization', `Bearer ${token}`)
      .send({ dryRun: true, email: 'workflow-lead@example.com' });
    expect(dryRes.status).toBe(200);
    expect(dryRes.body.dryRun).toBe(true);
    expect(dryRes.body.steps).toHaveLength(2);

    const afterDry = await query('SELECT run_count, is_active FROM email_automations WHERE id = $1', [wfId]);
    expect(afterDry[0].run_count).toBe(0);
    expect(afterDry[0].is_active).toBe(0);

    // Live test executes cleanly even while Draft and updates PostgreSQL state
    const liveTestRes = await request(app)
      .post(`/api/email/automations/${wfId}/trigger`)
      .set('Authorization', `Bearer ${token}`)
      .send({ email: 'workflow-lead@example.com' });
    expect(liveTestRes.status).toBe(200);
    expect(liveTestRes.body.started).toBe(1);
    expect(liveTestRes.body.isTest).toBe(true);

    const updatedContact = await query(
      'SELECT assigned_to, lead_status FROM email_contacts WHERE workspace_id = $1 AND email = $2',
      [workspaceId, 'workflow-lead@example.com']
    );
    expect(updatedContact[0].assigned_to).toBe('Alice Sales');
    expect(updatedContact[0].lead_status).toBe('engaged');

    const tasks = await query(
      'SELECT title FROM email_tasks WHERE workspace_id = $1 AND contact_id = $2',
      [workspaceId, contactRes.body.contact.id]
    );
    expect(tasks[0].title).toContain('Workflow Lead');

    // Activate then pause workflow explicitly
    const actRes = await request(app)
      .post(`/api/email/automations/${wfId}/toggle`)
      .set('Authorization', `Bearer ${token}`);
    expect(actRes.status).toBe(200);
    expect(actRes.body.is_active).toBe(1);

    const pauseRes = await request(app)
      .post(`/api/email/automations/${wfId}/toggle`)
      .set('Authorization', `Bearer ${token}`);
    expect(pauseRes.status).toBe(200);
    expect(pauseRes.body.is_active).toBe(0);
  });

  it('keeps multiple connected accounts and their mailbox messages completely isolated without leaking secrets', async () => {
    await execute(
      `INSERT INTO email_accounts (
         id, workspace_id, provider, email_address, display_name, custom_label,
         sender_name, is_default, status, oauth_access_token_enc, oauth_refresh_token_enc
       ) VALUES
       ('gm_test_1', $1, 'gmail_oauth', 'first@gmail.com', 'null', 'Work Gmail', 'Work Team', 1, 'active', 'secret_acc_1', 'secret_ref_1'),
       ('gm_test_2', $1, 'gmail_oauth', 'second@gmail.com', 'Personal Gmail', NULL, 'Personal', 0, 'active', 'secret_acc_2', 'secret_ref_2')`,
      [workspaceId]
    );

    await execute(
      `INSERT INTO email_messages (
         workspace_id, account_id, folder, direction, from_email, from_name, subject, body_text, received_at
       ) VALUES
       ($1, 'gm_test_1', 'inbox', 'inbound', 'client1@co.com', 'Client One', 'Work Inbox Subject', 'Hello Work', NOW()),
       ($1, 'gm_test_2', 'inbox', 'inbound', 'friend@co.com', 'Friend Two', 'Personal Inbox Subject', 'Hello Personal', NOW())`,
      [workspaceId]
    );

    const accRes = await request(app)
      .get('/api/email/accounts')
      .set('Authorization', `Bearer ${token}`);
    expect(accRes.status).toBe(200);
    expect(accRes.body.accounts).toHaveLength(2);
    const serialized = JSON.stringify(accRes.body.accounts);
    expect(serialized).not.toContain('secret_acc_1');
    expect(serialized).not.toContain('secret_ref_1');
    expect(serialized).not.toContain('secret_acc_2');
    expect(serialized).toContain('first@gmail.com');
    expect(serialized).toContain('second@gmail.com');

    // Account switching stays strictly isolated
    const msgRes1 = await request(app)
      .get('/api/email/messages?accountId=gm_test_1&folder=inbox')
      .set('Authorization', `Bearer ${token}`);
    expect(msgRes1.status).toBe(200);
    expect(msgRes1.body.messages.map(m => m.subject)).toEqual(['Work Inbox Subject']);

    const msgRes2 = await request(app)
      .get('/api/email/messages?accountId=gm_test_2&folder=inbox')
      .set('Authorization', `Bearer ${token}`);
    expect(msgRes2.status).toBe(200);
    expect(msgRes2.body.messages.map(m => m.subject)).toEqual(['Personal Inbox Subject']);
  });
});
