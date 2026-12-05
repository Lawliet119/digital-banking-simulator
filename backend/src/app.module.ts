import { Module, type Provider } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { runsHttp } from './common/app-role/app-role';
import { ConfigModule } from './config/config.module';
import { DatabaseModule } from './database/database.module';
import { JwtAuthGuard, RolesGuard } from '@modules/identity';
import { SuspendedCustomerGuard } from '@modules/accounts';
import { LookupRateLimitGuard, RateLimitModule, TransferRateLimitGuard } from './common/rate-limit';
import { modulesForRole } from './modules';
import { LoggingModule } from './common/logging/logging.module';
import { MetricsModule } from './common/metrics';
import { ShutdownModule } from './common/shutdown';

// JwtAuthGuard (DBS-50) is the default guard for every HTTP route — opt out with @Public(), never
// by omitting @UseGuards(). Only registered when this process serves HTTP: a `worker`-role
// process never imports IdentityModule (see modules/index.ts), so JwksVerifierService would be
// missing from the container and boot would crash if this ran unconditionally. CanActivate has no
// meaning for a worker anyway — it guards requests, and a worker has none.
//
// The per-IP limit (DBS-89) is a middleware in RateLimitModule, not a guard: it must count every
// request, also the ones for paths that do not exist, and run before any token is verified.
// TransferRateLimitGuard (DBS-89) is registered LAST, after RolesGuard, because it counts per
// customer and needs `request.user`; LookupRateLimitGuard follows it for the same reason. They fail open when Redis is slow or down.
//
// RolesGuard (DBS-51) is the second global guard and must stay after JwtAuthGuard: it reads
// `request.user`, which JwtAuthGuard sets. It only needs Reflector, so unlike JwtAuthGuard it
// adds nothing to IdentityModule's exports. A route with no @Roles needs only a valid token, so a
// developer who forgets @Roles opens the route to every role: test/roles-app.e2e-spec.ts fails
// when a route has neither @Roles nor @Public().
const httpGuardProviders: Provider[] = runsHttp()
  ? [
      { provide: APP_GUARD, useClass: JwtAuthGuard },
      { provide: APP_GUARD, useClass: RolesGuard },
      // ML M10: a customer with a LOCKED account reaches no customer route (403 ACCOUNT_SUSPENDED).
      { provide: APP_GUARD, useClass: SuspendedCustomerGuard },
      { provide: APP_GUARD, useClass: TransferRateLimitGuard },
      { provide: APP_GUARD, useClass: LookupRateLimitGuard },
    ]
  : [];

/**
 * Root module. Cross-cutting infrastructure is always loaded; business modules are chosen by
 * `APP_ROLE` in `modules/index.ts`.
 */
@Module({
  imports: [
    ConfigModule,
    LoggingModule,
    MetricsModule,
    DatabaseModule,
    ...(runsHttp() ? [ShutdownModule, RateLimitModule] : []),
    ...modulesForRole(),
  ],
  providers: httpGuardProviders,
})
export class AppModule {}
