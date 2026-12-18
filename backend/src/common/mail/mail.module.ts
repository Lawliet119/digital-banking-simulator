import { Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { resolve } from 'node:path';
import { authConfig } from '@config/auth.config';
import { LocalFileMailer, Mailer, SesMailer } from './mailer';

@Module({
  providers: [
    {
      // SES in the cloud, files on a developer's machine (the schema allows local only there).
      provide: Mailer,
      inject: [authConfig.KEY],
      useFactory: (auth: ConfigType<typeof authConfig>): Mailer =>
        auth.local
          ? new LocalFileMailer(resolve(process.env.LOCAL_MAIL_DIR ?? '.local-mail'))
          : new SesMailer(process.env.MAIL_FROM || undefined),
    },
  ],
  exports: [Mailer],
})
export class MailModule {}
