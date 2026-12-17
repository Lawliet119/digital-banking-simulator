// Load test without Cognito: registers the operator of the self-signed tokens (load-tests/self-signed-tokens.cjs) as a
// counter maker, so the preparation can deposit. Runs inside the api image (load-maker.sh: a one-off task of the
// migrate family, role dbs_migrator), cwd = the app directory. Safe to run again. Temporary load stack only.
const source = require(require('node:path').resolve('dist/database/data-source.js')).default;

const SUB = 'load-operator';
const REGISTER = `
WITH u AS (
  INSERT INTO users (cognito_sub) VALUES ($1)
  ON CONFLICT (cognito_sub) DO UPDATE SET cognito_sub = EXCLUDED.cognito_sub RETURNING id
)
INSERT INTO staff_directory (user_id, email, role, kind)
SELECT id, $2, 'operator', 'maker' FROM u
ON CONFLICT (user_id) DO NOTHING`;

(async () => {
  await source.initialize();
  await source.query(REGISTER, [SUB, `${SUB}@loadtest.dbs.invalid`]);
  const [{ n }] = await source.query(
    `SELECT count(*)::int AS n FROM staff_directory s JOIN users u ON u.id = s.user_id
      WHERE u.cognito_sub = $1 AND s.kind = 'maker'`,
    [SUB],
  );
  await source.destroy();
  console.log(`load maker registered: ${n}`);
  process.exit(n === 1 ? 0 : 1);
})().catch(error => {
  console.error(error.message);
  process.exit(1);
});
