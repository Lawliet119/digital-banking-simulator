import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2';

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

/** ADR-27: the one place mail leaves the system from. Nothing of a mail is ever logged. */
export abstract class Mailer {
  abstract send(mail: Mail): Promise<void>;
}

/** Amazon SES. Without a sender address the send fails, so what needs a mail is refused, not skipped. */
export class SesMailer extends Mailer {
  private client?: SESv2Client;

  constructor(
    private readonly from: string | undefined,
    private readonly injected?: SESv2Client,
  ) {
    super();
  }

  async send(mail: Mail): Promise<void> {
    if (!this.from) throw new Error('MAIL_FROM is not set');
    // Short and without retries beyond one: a customer is waiting on the request that sends it.
    this.client ??= this.injected ?? new SESv2Client({ maxAttempts: 2 });
    await this.client.send(
      new SendEmailCommand({
        FromEmailAddress: this.from,
        Destination: { ToAddresses: [mail.to] },
        Content: {
          Simple: {
            Subject: { Data: mail.subject, Charset: 'UTF-8' },
            Body: { Text: { Data: mail.text, Charset: 'UTF-8' } },
          },
        },
      }),
      { abortSignal: AbortSignal.timeout(5000) },
    );
  }
}

/** AUTH_MODE=local only: each mail becomes a file, so a developer and the browser tests can read it. */
export class LocalFileMailer extends Mailer {
  constructor(private readonly directory: string) {
    super();
  }

  async send(mail: Mail): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const name = `${Date.now()}-${randomUUID()}.txt`;
    await writeFile(
      join(this.directory, name),
      `To: ${mail.to}\nSubject: ${mail.subject}\n\n${mail.text}\n`,
      'utf8',
    );
  }
}
