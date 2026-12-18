import { randomUUID } from 'node:crypto';
import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminGetUserCommand,
  CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';

export type StaffRole = 'operator' | 'auditor' | 'admin';

export class UserDirectoryError extends Error {
  constructor(
    readonly code: 'ALREADY_EXISTS' | 'PROVIDER_FAILED',
    message: string,
  ) {
    super(message);
  }
}

/**
 * Where staff accounts are made (ADR-25). The workflow `create-staff` asks this port; the answer is the
 * `sub` of the new user, which the caller writes into `users` and `staff_directory`.
 */
export abstract class UserDirectory {
  abstract createUser(input: { email: string; role: StaffRole }): Promise<{ sub: string }>;
  /** Takes back an account whose database rows could not be written; best effort, never throws. */
  abstract removeUser(email: string): Promise<void>;
  /** ADR-27: the email address of the user with this `sub`; throws when it cannot be read. */
  abstract emailOf(sub: string): Promise<string>;
}

/**
 * Cognito: `AdminCreateUser` with no password and no `MessageAction`, so Cognito makes a temporary
 * password and mails it, and the first sign-in answers `NEW_PASSWORD_REQUIRED` (the login page handles
 * it). The app never holds a password. Needs `cognito-idp:AdminCreateUser`, `AdminAddUserToGroup`
 * and `AdminDeleteUser` (the last undoes a user whose group could not be set).
 */
export class CognitoUserDirectory extends UserDirectory {
  constructor(
    private readonly poolId: string | undefined,
    private readonly injected?: CognitoIdentityProviderClient,
  ) {
    super();
  }

  private client?: CognitoIdentityProviderClient;
  private connection(): { client: CognitoIdentityProviderClient; poolId: string } {
    if (!this.poolId) {
      throw new UserDirectoryError('PROVIDER_FAILED', 'COGNITO_USER_POOL_ID is not set');
    }
    // A pool id is `<region>_<id>`: call the region of the pool, whatever AWS_REGION says.
    this.client ??=
      this.injected ?? new CognitoIdentityProviderClient({ region: this.poolId.split('_')[0] });
    return { client: this.client, poolId: this.poolId };
  }

  async createUser(input: { email: string; role: StaffRole }): Promise<{ sub: string }> {
    const { client, poolId } = this.connection();
    let sub: string | undefined;
    try {
      const created = await client.send(
        new AdminCreateUserCommand({
          UserPoolId: poolId,
          Username: input.email,
          UserAttributes: [
            { Name: 'email', Value: input.email },
            { Name: 'email_verified', Value: 'true' },
          ],
          DesiredDeliveryMediums: ['EMAIL'],
        }),
      );
      sub = created.User?.Attributes?.find(attribute => attribute.Name === 'sub')?.Value;
    } catch (error) {
      if ((error as { name?: string }).name === 'UsernameExistsException') {
        throw new UserDirectoryError('ALREADY_EXISTS', 'An account with this email already exists');
      }
      throw new UserDirectoryError('PROVIDER_FAILED', (error as Error).message);
    }
    try {
      if (!sub) throw new Error('Cognito returned no sub');
      await client.send(
        new AdminAddUserToGroupCommand({
          UserPoolId: poolId,
          Username: input.email,
          GroupName: input.role,
        }),
      );
      return { sub };
    } catch (error) {
      // A user with no group could sign in and be refused everywhere: take the account back.
      await client
        .send(new AdminDeleteUserCommand({ UserPoolId: poolId, Username: input.email }))
        .catch(() => undefined);
      throw new UserDirectoryError('PROVIDER_FAILED', (error as Error).message);
    }
  }

  /** Needs `cognito-idp:AdminGetUser`. In a pool that signs in by email the username is the `sub`. */
  async emailOf(sub: string): Promise<string> {
    const { client, poolId } = this.connection();
    const user = await client.send(new AdminGetUserCommand({ UserPoolId: poolId, Username: sub }));
    const email = user.UserAttributes?.find(attribute => attribute.Name === 'email')?.Value;
    if (!email) throw new UserDirectoryError('PROVIDER_FAILED', 'The user has no email');
    return email;
  }

  async removeUser(email: string): Promise<void> {
    try {
      const { client, poolId } = this.connection();
      await client.send(new AdminDeleteUserCommand({ UserPoolId: poolId, Username: email }));
    } catch {
      // Best effort: the caller is already failing and must report its own error.
    }
  }
}

/** AUTH_MODE=local: no pool, no mail. The new user gets a `sub` and a token comes from `npm run auth:dev-token`. */
export class LocalUserDirectory extends UserDirectory {
  createUser(_input: { email: string; role: StaffRole }): Promise<{ sub: string }> {
    return Promise.resolve({ sub: randomUUID() });
  }

  removeUser(): Promise<void> {
    return Promise.resolve();
  }

  /** A local token has no email: a made-up address of a domain that cannot receive mail. */
  emailOf(sub: string): Promise<string> {
    return Promise.resolve(`${sub}@local.test`);
  }
}
