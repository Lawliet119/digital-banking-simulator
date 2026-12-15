import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  type CognitoIdentityProviderClient,
} from '@aws-sdk/client-cognito-identity-provider';
import { CognitoUserDirectory, LocalUserDirectory, UserDirectoryError } from './user-directory';

type Sent = { constructor: { name: string }; input: Record<string, unknown> };

function fakeClient(behaviour: (command: Sent) => unknown): {
  client: CognitoIdentityProviderClient;
  sent: Sent[];
} {
  const sent: Sent[] = [];
  const client = {
    send: async (command: Sent) => {
      sent.push(command);
      await Promise.resolve();
      return behaviour(command);
    },
  } as unknown as CognitoIdentityProviderClient;
  return { client, sent };
}
const created = { User: { Attributes: [{ Name: 'sub', Value: 'sub-123' }] } };
const named = (name: string) => Object.assign(new Error(name), { name });

describe('CognitoUserDirectory', () => {
  it('TC-WF-50 creates the user so that Cognito mails the temporary password, then adds the group', async () => {
    const { client, sent } = fakeClient(command =>
      command instanceof AdminCreateUserCommand ? created : {},
    );
    const directory = new CognitoUserDirectory('ap-southeast-2_abc', client);

    await expect(
      directory.createUser({ email: 'quang@dbs.local', role: 'operator' }),
    ).resolves.toEqual({
      sub: 'sub-123',
    });

    const create = sent[0] as unknown as AdminCreateUserCommand;
    expect(create).toBeInstanceOf(AdminCreateUserCommand);
    expect(create.input).toMatchObject({
      UserPoolId: 'ap-southeast-2_abc',
      Username: 'quang@dbs.local',
      DesiredDeliveryMediums: ['EMAIL'],
    });
    expect(create.input.UserAttributes).toEqual([
      { Name: 'email', Value: 'quang@dbs.local' },
      { Name: 'email_verified', Value: 'true' },
    ]);
    // Cognito makes and mails the password; the app never sees one.
    expect(create.input).not.toHaveProperty('TemporaryPassword');
    expect(create.input).not.toHaveProperty('MessageAction');
    const group = sent[1] as unknown as AdminAddUserToGroupCommand;
    expect(group).toBeInstanceOf(AdminAddUserToGroupCommand);
    expect(group.input).toMatchObject({ Username: 'quang@dbs.local', GroupName: 'operator' });
  });

  it('TC-WF-51 deletes the half-made user when the group cannot be added', async () => {
    const { client, sent } = fakeClient(command => {
      if (command instanceof AdminCreateUserCommand) return created;
      if (command instanceof AdminAddUserToGroupCommand) throw named('ResourceNotFoundException');
      return {};
    });
    const directory = new CognitoUserDirectory('ap-southeast-2_abc', client);

    await expect(
      directory.createUser({ email: 'a@dbs.local', role: 'admin' }),
    ).rejects.toMatchObject({
      code: 'PROVIDER_FAILED',
    });
    const last = sent[sent.length - 1] as unknown as AdminDeleteUserCommand;
    expect(last).toBeInstanceOf(AdminDeleteUserCommand);
    expect(last.input).toMatchObject({ Username: 'a@dbs.local' });
  });

  it('TC-WF-52 reports an email that already has an account', async () => {
    const { client, sent } = fakeClient(() => {
      throw named('UsernameExistsException');
    });
    const directory = new CognitoUserDirectory('ap-southeast-2_abc', client);

    const error = await directory
      .createUser({ email: 'a@dbs.local', role: 'auditor' })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UserDirectoryError);
    expect(error).toMatchObject({ code: 'ALREADY_EXISTS' });
    expect(sent).toHaveLength(1);
  });

  it('TC-WF-53 refuses to run without a pool id, and when Cognito returns no sub', async () => {
    await expect(
      new CognitoUserDirectory(undefined).createUser({ email: 'a@dbs.local', role: 'admin' }),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
    const { client } = fakeClient(() => ({ User: { Attributes: [] } }));
    await expect(
      new CognitoUserDirectory('ap-southeast-2_abc', client).createUser({
        email: 'a@dbs.local',
        role: 'admin',
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  });
});

describe('CognitoUserDirectory.removeUser', () => {
  it('TC-WF-55 deletes the account and never throws, even when Cognito or the pool id fails', async () => {
    const { client, sent } = fakeClient(() => ({}));
    await new CognitoUserDirectory('ap-southeast-2_abc', client).removeUser('quang@dbs.local');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBeInstanceOf(AdminDeleteUserCommand);
    expect(sent[0].input).toMatchObject({ Username: 'quang@dbs.local' });

    const failing = fakeClient(() => {
      throw named('InternalErrorException');
    });
    await expect(
      new CognitoUserDirectory('ap-southeast-2_abc', failing.client).removeUser('a@b.c'),
    ).resolves.toBeUndefined();
    await expect(new CognitoUserDirectory(undefined).removeUser('a@b.c')).resolves.toBeUndefined();
  });
});

describe('LocalUserDirectory', () => {
  it('TC-WF-54 makes a UUID sub without touching the network', async () => {
    const directory = new LocalUserDirectory();
    const result = await directory.createUser({ email: 'a@dbs.local', role: 'operator' });
    expect(result.sub).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});
