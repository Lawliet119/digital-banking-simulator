import { Mailer, type Mail } from '../../src/common/mail';

/** ADR-27: keeps the mails in memory so a suite can read the code; `failing` makes every send fail. */
export class RecordingMailer extends Mailer {
  readonly sent: Mail[] = [];
  failing = false;

  send(mail: Mail): Promise<void> {
    if (this.failing) return Promise.reject(new Error('mail provider down'));
    this.sent.push(mail);
    return Promise.resolve();
  }
}
