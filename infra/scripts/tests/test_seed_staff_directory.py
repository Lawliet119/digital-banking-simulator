#!/usr/bin/env python3
"""Test của infra/scripts/seed-staff-directory.sh (ADR-25) bằng `aws` giả; chỉ dùng thư viện chuẩn.

Chạy: python3 infra/scripts/tests/test_seed_staff_directory.py

Script chỉ ĐỌC Cognito (admin-get-user) để biết `sub` của ba tài khoản demo và in SQL ghi `users` và
`staff_directory`; không ghi gì lên AWS, không đụng mật khẩu.
"""
import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
SCRIPT = HERE.parent / "seed-staff-directory.sh"
# BASH_EXE: máy Windows có `bash` của WSL đứng trước Git Bash trong PATH; CI Linux dùng bash thường.
BASH = os.environ.get("BASH_EXE") or shutil.which("bash") or "bash"
POOL = "ap-southeast-2_ABCDEFGHI"
SUBS = {
    "operator.demo@dbs.invalid": "11111111-1111-4111-8111-111111111111",
    "operator2.demo@dbs.invalid": "44444444-4444-4444-8444-444444444444",
    "auditor.demo@dbs.invalid": "22222222-2222-4222-8222-222222222222",
    "admin.demo@dbs.invalid": "33333333-3333-4333-8333-333333333333",
}

FAKE_AWS = r'''#!/usr/bin/env python3
import json, os, sys
argv = sys.argv[1:]
with open(os.path.join(os.environ["FAKE_STATE"], "calls.jsonl"), "a") as f:
    f.write(json.dumps({"argv": argv}) + "\n")
if argv[:2] != ["cognito-idp", "admin-get-user"]:
    sys.stderr.write("unexpected call\n")
    sys.exit(99)
user = argv[argv.index("--username") + 1]
mode = os.environ.get("FAKE_MODE", "ok")
if mode == "missing":
    sys.stderr.write("\naws: [ERROR]: An error occurred (UserNotFoundException) when calling the AdminGetUser operation: fake\n")
    sys.exit(254)
subs = json.loads(os.environ["FAKE_SUBS"])
sys.stdout.write(("not-a-uuid" if mode == "badsub" else subs[user]) + "\n")
'''


class SeedStaffDirectory(unittest.TestCase):
    def run_script(self, *args, mode="ok", pool=POOL):
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = pathlib.Path(tmp, "bin")
            bin_dir.mkdir()
            aws = bin_dir / "aws"
            aws.write_text(FAKE_AWS, encoding="utf-8")
            aws.chmod(0o755)
            env = dict(os.environ, PATH=f"{bin_dir}{os.pathsep}{os.environ['PATH']}", FAKE_STATE=tmp,
                       FAKE_MODE=mode, FAKE_SUBS=json.dumps(SUBS))
            env.pop("COGNITO_USER_POOL_ID", None)
            if pool:
                env["COGNITO_USER_POOL_ID"] = pool
            done = subprocess.run([BASH, str(SCRIPT), *args], env=env, capture_output=True, text=True, encoding="utf-8")
            calls_file = pathlib.Path(tmp, "calls.jsonl")
            calls = [json.loads(l) for l in calls_file.read_text().splitlines()] if calls_file.exists() else []
            return done, calls

    def test_prints_idempotent_sql_for_the_demo_staff(self):
        done, calls = self.run_script()
        self.assertEqual(done.returncode, 0, done.stderr)
        sql = done.stdout
        self.assertEqual(len(calls), 4)
        for email, sub in SUBS.items():
            self.assertIn(f"'{sub}'", sql)
            self.assertIn(f"'{email}'", sql)
        self.assertEqual(sql.count("ON CONFLICT (cognito_sub) DO NOTHING"), 4)
        self.assertTrue(sql.lstrip().startswith("BEGIN;"))
        self.assertTrue(sql.rstrip().endswith("COMMIT;"))

    def test_only_the_demo_operators_are_makers(self):
        done, _ = self.run_script()
        rows = [l for l in done.stdout.splitlines() if "FROM users WHERE" in l]
        self.assertEqual(len(rows), 4)
        self.assertEqual(sum("'maker'" in l for l in rows), 2)
        self.assertTrue(any("'operator', 'maker'" in l for l in rows))
        self.assertEqual(sum("NULL" in l for l in rows), 2)
        self.assertNotIn("'checker'", done.stdout)

    def test_dry_run_calls_nothing_and_prints_the_plan(self):
        done, calls = self.run_script("--dry-run")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(calls, [])
        self.assertIn("dry-run", done.stdout)
        self.assertNotIn("INSERT", done.stdout)

    def test_refuses_a_sub_that_is_not_a_uuid(self):
        done, _ = self.run_script(mode="badsub")
        self.assertNotEqual(done.returncode, 0)
        self.assertNotIn("INSERT", done.stdout)

    def test_stops_when_an_account_is_missing(self):
        done, _ = self.run_script(mode="missing")
        self.assertNotEqual(done.returncode, 0)
        self.assertNotIn("INSERT", done.stdout)
        self.assertIn("seed-cognito.sh", done.stderr)

    def test_needs_the_pool_id_and_rejects_unknown_arguments(self):
        done, calls = self.run_script(pool="")
        self.assertEqual(done.returncode, 2)
        self.assertEqual(calls, [])
        done, _ = self.run_script("--oops")
        self.assertEqual(done.returncode, 2)


if __name__ == "__main__":
    unittest.main()
