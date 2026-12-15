import { Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { authConfig } from '@config/auth.config';
import { IdentityController } from './identity.controller';
import { IdentityService } from './identity.service';
import { JwksVerifierService } from './jwks-verifier.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { CognitoUserDirectory, LocalUserDirectory, UserDirectory } from './user-directory';

// IdentityService is exported too: JwtAuthGuard is the global APP_GUARD (app.module.ts), so Nest
// resolves its dependencies from AppModule's injector, not from this module's.
@Module({
  controllers: [IdentityController],
  providers: [
    JwksVerifierService,
    IdentityService,
    JwtAuthGuard,
    {
      // Cognito in the cloud, a UUID generator locally (no mail, no network).
      provide: UserDirectory,
      inject: [authConfig.KEY],
      useFactory: (auth: ConfigType<typeof authConfig>): UserDirectory =>
        auth.local ? new LocalUserDirectory() : new CognitoUserDirectory(auth.cognito.userPoolId),
    },
  ],
  exports: [JwksVerifierService, IdentityService, JwtAuthGuard, UserDirectory],
})
export class IdentityModule {}
