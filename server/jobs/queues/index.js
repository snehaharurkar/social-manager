const QUEUES = {
  SOCIAL_PUBLISH: 'social.publish',
  SOCIAL_PUBLISH_DLQ: 'social.publish.dlq',
  EMAIL_CAMPAIGN: 'email.campaign',
  EMAIL_CAMPAIGN_DLQ: 'email.campaign.dlq',
  EMAIL_AUTOMATION: 'email.automation',
  EMAIL_AUTOMATION_DLQ: 'email.automation.dlq',
  WHATSAPP_CAMPAIGN: 'whatsapp.campaign',
  WHATSAPP_CAMPAIGN_DLQ: 'whatsapp.campaign.dlq',
  TELEGRAM_SCHEDULED: 'telegram.scheduled',
  TELEGRAM_SCHEDULED_DLQ: 'telegram.scheduled.dlq',
  CALLING_CAMPAIGN: 'calling.campaign',
  CALLING_CAMPAIGN_DLQ: 'calling.campaign.dlq',
  FOLLOWUPS: 'automation.followups',
  FOLLOWUPS_DLQ: 'automation.followups.dlq',
  NOTIFICATIONS: 'app.notifications',
  NOTIFICATIONS_DLQ: 'app.notifications.dlq',
  WEBHOOK_OUTBOX: 'webhook.outbox',
  WEBHOOK_OUTBOX_DLQ: 'webhook.outbox.dlq',
  COMMENT_SYNC: 'social.comment_sync',
  OUTBOX_SWEEPER: 'webhook.outbox_sweeper',
  AGENT_MISSIONS: 'agent.missions',
  AGENT_MISSIONS_DLQ: 'agent.missions.dlq',
  COMMENT_ENGAGEMENT: 'comment.engagement',
  COMMENT_ENGAGEMENT_DLQ: 'comment.engagement.dlq',
  KNOWLEDGE_INGESTION: 'knowledge.ingestion',
  KNOWLEDGE_INGESTION_DLQ: 'knowledge.ingestion.dlq',
  DAILY_JOBS: 'content.daily_jobs',
  DAILY_JOBS_DLQ: 'content.daily_jobs.dlq'
};

const QUEUE_DEFINITIONS = [
  { name: QUEUES.SOCIAL_PUBLISH_DLQ, options: { retentionDays: 14 } },
  {
    name: QUEUES.SOCIAL_PUBLISH,
    options: {
      retryLimit: 5,
      retryDelay: 15,
      retryBackoff: true,
      expireInSeconds: 600,
      retentionDays: 7,
      deadLetter: QUEUES.SOCIAL_PUBLISH_DLQ
    }
  },
  { name: QUEUES.EMAIL_CAMPAIGN_DLQ, options: { retentionDays: 14 } },
  {
    name: QUEUES.EMAIL_CAMPAIGN,
    options: {
      retryLimit: 4,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 1800,
      retentionDays: 7,
      deadLetter: QUEUES.EMAIL_CAMPAIGN_DLQ
    }
  },
  { name: QUEUES.EMAIL_AUTOMATION_DLQ, options: { retentionDays: 14 } },
  {
    name: QUEUES.EMAIL_AUTOMATION,
    options: {
      retryLimit: 4,
      retryDelay: 20,
      retryBackoff: true,
      expireInSeconds: 300,
      retentionDays: 7,
      deadLetter: QUEUES.EMAIL_AUTOMATION_DLQ
    }
  },
  { name: QUEUES.WHATSAPP_CAMPAIGN_DLQ, options: { retentionDays: 14 } },
  {
    name: QUEUES.WHATSAPP_CAMPAIGN,
    options: {
      retryLimit: 4,
      retryDelay: 20,
      retryBackoff: true,
      expireInSeconds: 1800,
      retentionDays: 7,
      deadLetter: QUEUES.WHATSAPP_CAMPAIGN_DLQ
    }
  },
  { name: QUEUES.TELEGRAM_SCHEDULED_DLQ, options: { retentionDays: 14 } },
  {
    name: QUEUES.TELEGRAM_SCHEDULED,
    options: {
      retryLimit: 5,
      retryDelay: 15,
      retryBackoff: true,
      expireInSeconds: 300,
      retentionDays: 7,
      deadLetter: QUEUES.TELEGRAM_SCHEDULED_DLQ
    }
  },
  { name: QUEUES.CALLING_CAMPAIGN_DLQ, options: { retentionDays: 14 } },
  {
    name: QUEUES.CALLING_CAMPAIGN,
    options: {
      retryLimit: 3,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 3600,
      retentionDays: 7,
      deadLetter: QUEUES.CALLING_CAMPAIGN_DLQ
    }
  },
  { name: QUEUES.FOLLOWUPS_DLQ, options: { retentionDays: 14 } },
  {
    name: QUEUES.FOLLOWUPS,
    options: {
      retryLimit: 3,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 600,
      retentionDays: 7,
      deadLetter: QUEUES.FOLLOWUPS_DLQ
    }
  },
  { name: QUEUES.NOTIFICATIONS_DLQ, options: { retentionDays: 14 } },
  {
    name: QUEUES.NOTIFICATIONS,
    options: {
      retryLimit: 5,
      retryDelay: 10,
      retryBackoff: true,
      expireInSeconds: 120,
      retentionDays: 7,
      deadLetter: QUEUES.NOTIFICATIONS_DLQ
    }
  },
  { name: QUEUES.WEBHOOK_OUTBOX_DLQ, options: { retentionDays: 14 } },
  {
    name: QUEUES.WEBHOOK_OUTBOX,
    options: {
      retryLimit: 5,
      retryDelay: 10,
      retryBackoff: true,
      expireInSeconds: 300,
      retentionDays: 7,
      deadLetter: QUEUES.WEBHOOK_OUTBOX_DLQ
    }
  },
  {
    name: QUEUES.COMMENT_SYNC,
    options: {
      retryLimit: 2,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 300,
      retentionDays: 3
    }
  },
  {
    name: QUEUES.OUTBOX_SWEEPER,
    options: {
      retryLimit: 1,
      expireInSeconds: 120,
      retentionDays: 1
    }
  },
  { name: QUEUES.AGENT_MISSIONS_DLQ, options: { retentionDays: 30 } },
  {
    name: QUEUES.AGENT_MISSIONS,
    options: {
      retryLimit: 3,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 1800,
      retentionDays: 30,
      deadLetter: QUEUES.AGENT_MISSIONS_DLQ
    }
  },
  { name: QUEUES.COMMENT_ENGAGEMENT_DLQ, options: { retentionDays: 30 } },
  {
    name: QUEUES.COMMENT_ENGAGEMENT,
    options: {
      retryLimit: 3,
      retryDelay: 15,
      retryBackoff: true,
      expireInSeconds: 300,
      retentionDays: 14,
      deadLetter: QUEUES.COMMENT_ENGAGEMENT_DLQ
    }
  },
  { name: QUEUES.KNOWLEDGE_INGESTION_DLQ, options: { retentionDays: 14 } },
  {
    name: QUEUES.KNOWLEDGE_INGESTION,
    options: {
      retryLimit: 3,
      retryDelay: 10,
      retryBackoff: true,
      expireInSeconds: 900,
      retentionDays: 14,
      deadLetter: QUEUES.KNOWLEDGE_INGESTION_DLQ
    }
  },
  { name: QUEUES.DAILY_JOBS_DLQ, options: { retentionDays: 14 } },
  {
    // No automatic retry: a run saves its own errors and is retried from the Daily Jobs page,
    // resuming from the failed step without posting twice.
    name: QUEUES.DAILY_JOBS,
    options: {
      retryLimit: 0,
      expireInSeconds: 3600,
      retentionDays: 14,
      deadLetter: QUEUES.DAILY_JOBS_DLQ
    }
  }
];

module.exports = {
  QUEUES,
  QUEUE_DEFINITIONS
};
