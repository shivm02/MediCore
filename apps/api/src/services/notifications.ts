import { Queue } from 'bullmq';
import IORedis from 'ioredis';

export interface NotificationJob {
  idempotencyKey: string;
  channel: 'email' | 'sms';
  recipient: string;
  template: string;
  payload: Record<string, unknown>;
}

let queueInstance: Queue<NotificationJob> | null = null;

export function getNotificationQueue(): Queue<NotificationJob> {
  if (!queueInstance) {
    const connection = new IORedis(process.env.REDIS_URL || 'redis://redis:6379', {
      maxRetriesPerRequest: null,
    });
    queueInstance = new Queue<NotificationJob>('medicore-notifications', {
      connection: connection as any,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: 500,
        removeOnFail: 1000,
      },
    });
  }
  return queueInstance;
}

export async function enqueueNotification(job: NotificationJob) {
  const queue = getNotificationQueue();
  return queue.add(job.template, job, { jobId: job.idempotencyKey });
}
