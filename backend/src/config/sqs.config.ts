import { registerAs } from '@nestjs/config';
import { validateEnv } from './validation.schema';

export interface SqsConfig {
  readonly region: string;
  /** Set only for local ElasticMQ; undefined on AWS so the SDK uses the real endpoint. */
  readonly endpoint?: string;
  readonly riskQueueUrl?: string;
  readonly notificationQueueUrl?: string;
  /** Optional graph-sync queue (G4); unset means outbox relay does not publish to it. */
  readonly graphQueueUrl?: string;
}

export const sqsConfig = registerAs('sqs', (): SqsConfig => {
  const env = validateEnv(process.env);
  return {
    region: env.AWS_REGION,
    endpoint: env.SQS_ENDPOINT,
    riskQueueUrl: env.SQS_RISK_QUEUE_URL,
    notificationQueueUrl: env.SQS_NOTIFICATION_QUEUE_URL,
    ...(env.SQS_GRAPH_QUEUE_URL ? { graphQueueUrl: env.SQS_GRAPH_QUEUE_URL } : {}),
  };
});
