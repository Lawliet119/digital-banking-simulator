#!/usr/bin/env python3
"""Test của .github/scripts/deploy.sh (DBS-38, TC-38-04..13) bằng `aws`, `curl` và `gh` giả; chỉ dùng thư viện chuẩn.

Chạy: python3 .github/scripts/tests/test_deploy.py
"""
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
SCRIPT = HERE.parent / "deploy.sh"
FAKE_AWS = HERE / "fake_aws_deploy.py"
REPO = "123456789012.dkr.ecr.ap-southeast-1.amazonaws.com/dbs-api"
OLD, NEW = "1" * 40, "2" * 40
ARN_OLD = "arn:aws:ecs:ap-southeast-1:123456789012:task-definition/dbs-api:7"
ARN_NEW = "arn:aws:ecs:ap-southeast-1:123456789012:task-definition/dbs-api:8"
W_OLD = "arn:aws:ecs:ap-southeast-1:123456789012:task-definition/dbs-worker:2"
W_NEW = "arn:aws:ecs:ap-southeast-1:123456789012:task-definition/dbs-worker:3"
G_OLD = "arn:aws:ecs:ap-southeast-1:123456789012:task-definition/dbs-worker-graph:5"
G_NEW = "arn:aws:ecs:ap-southeast-1:123456789012:task-definition/dbs-worker-graph:6"


def td_response(image, with_secrets=True):
    c = {"name": "api", "image": image, "essential": True, "environment": [{"name": "APP_ROLE", "value": "api"}]}
    if with_secrets:
        c["secrets"] = [{"name": "PGPASSWORD", "valueFrom": "arn:aws:secretsmanager:ap-southeast-1:123456789012:secret:x:password::"}]
    return {"taskDefinition": {"taskDefinitionArn": ARN_OLD, "family": "dbs-api", "revision": 7, "status": "ACTIVE",
                               "networkMode": "awsvpc", "requiresCompatibilities": ["FARGATE"], "cpu": "512",
                               "memory": "1024", "containerDefinitions": [c]},
            "tags": [{"key": "project", "value": "dbs"}]}


def service(td=ARN_OLD, desired=1, status="ACTIVE", deployments=None, events=None):
    return {"services": [{"serviceName": "api", "status": status, "desiredCount": desired, "taskDefinition": td,
                          "networkConfiguration": {"awsvpcConfiguration": {
                              "subnets": ["subnet-a", "subnet-b"], "securityGroups": ["sg-api"], "assignPublicIp": "ENABLED"}},
                          "deployments": deployments or [{"status": "PRIMARY", "taskDefinition": td, "rolloutState": "COMPLETED"}],
                          "events": [{"message": m} for m in (events or [])]}], "failures": []}


def deployment(td, state):
    return [{"status": "PRIMARY", "taskDefinition": td, "rolloutState": state}]


# BL-248: service/family worker (container `worker`; desired mặc định 1)
def worker_td_response(image):
    c = {"name": "worker", "image": image, "essential": True, "stopTimeout": 60,
         "environment": [{"name": "APP_ROLE", "value": "worker"}]}
    return {"taskDefinition": {"taskDefinitionArn": W_OLD, "family": "dbs-worker", "revision": 2, "status": "ACTIVE",
                               "networkMode": "awsvpc", "requiresCompatibilities": ["FARGATE"], "cpu": "256",
                               "memory": "512", "containerDefinitions": [c]},
            "tags": [{"key": "project", "value": "dbs"}]}


def worker_service(td=W_OLD, desired=1, running=None, state="COMPLETED", status="ACTIVE", events=None, primary=None):
    running = desired if running is None else running
    return {"services": [{"serviceName": "worker", "status": status, "desiredCount": desired, "runningCount": running,
                          "taskDefinition": td,
                          "deployments": [{"status": "PRIMARY", "taskDefinition": primary or td, "rolloutState": state,
                                           "desiredCount": desired, "runningCount": running}],
                          "events": [{"message": m} for m in (events or [])]}], "failures": []}


# BL-460: service/family worker-graph (container `worker` cạnh `neo4j`; một task)
def graph_td_response(image):
    worker = {"name": "worker", "image": image, "essential": True, "stopTimeout": 60,
              "environment": [{"name": "APP_ROLE", "value": "worker"}, {"name": "WORKER_JOBS", "value": "graph"}]}
    neo4j = {"name": "neo4j", "image": "public.ecr.aws/docker/library/neo4j:5.26.0-community", "essential": False}
    return {"taskDefinition": {"taskDefinitionArn": G_OLD, "family": "dbs-worker-graph", "revision": 5, "status": "ACTIVE",
                               "networkMode": "awsvpc", "requiresCompatibilities": ["FARGATE"], "cpu": "4096",
                               "memory": "12288", "containerDefinitions": [worker, neo4j]},
            "tags": [{"key": "project", "value": "dbs"}]}


def graph_service(td=G_OLD, desired=1, running=None, state="COMPLETED", status="ACTIVE", events=None, primary=None):
    s = worker_service(td, desired, running, state, status, events, primary)
    s["services"][0]["serviceName"] = "worker-graph"
    return s


def migrate_defaults():
    arn = "arn:aws:ecs:ap-southeast-1:123456789012:task/dbs-dev/0123456789abcdef0123456789abcdef"
    td = {"taskDefinition": {"taskDefinitionArn": "arn:aws:ecs:ap-southeast-1:123456789012:task-definition/dbs-migrate:3",
                             "family": "dbs-migrate", "networkMode": "awsvpc", "containerDefinitions": [{
                                 "name": "migrate", "image": f"{REPO}:{OLD}", "essential": True,
                                 "logConfiguration": {"logDriver": "awslogs", "options": {
                                     "awslogs-group": "/dbs/dev/api", "awslogs-stream-prefix": "migrate"}}}]}}
    return {"migrate_task_definition_response": td,
            "register_arn_migrate": "arn:aws:ecs:ap-southeast-1:123456789012:task-definition/dbs-migrate:4",
            "run_task": {"tasks": [{"taskArn": arn}], "failures": []},
            "describe_tasks": [{"tasks": [{"taskArn": arn, "lastStatus": "STOPPED",
                                           "containers": [{"name": "migrate", "exitCode": 0}]}], "failures": []}]}


class Env:
    def __init__(self, **scenario):
        self.tmp = tempfile.TemporaryDirectory()
        root = pathlib.Path(self.tmp.name)
        self.state, self.bin = root / "state", root / "bin"
        self.state.mkdir()
        self.bin.mkdir()
        base = {"describe_services": [service()], "ecr_images": 1, "task_definition_response": td_response(f"{REPO}:{OLD}"),
                "register_arn": ARN_NEW}
        base.update({"describe_services_worker": [worker_service(), worker_service(W_NEW)],
                     "worker_task_definition_response": worker_td_response(f"{REPO}:{OLD}"), "register_arn_worker": W_NEW})
        base.update(migrate_defaults())  # DBS-68: deploy.sh luôn chạy migrate.sh; mặc định task migration thành công
        base.update(scenario)
        (self.state / "scenario.json").write_text(json.dumps(base))
        self.write("aws", f'#!/bin/sh\nexec "{sys.executable}" "{FAKE_AWS}" "$@"\n')
        self.write("curl", f"""#!/bin/sh
url=""; for a in "$@"; do case "$a" in https://*) url="$a";; esac; done
echo "$url" >> "{self.state}/curl.log"
case "$url" in *live) name=live;; *) name=ready;; esac
seq="$(printenv FAKE_CURL_$name)"; seq="${{seq:-200}}"
n=$(cat "{self.state}/curl.$name" 2>/dev/null || echo 0); echo $((n+1)) > "{self.state}/curl.$name"
echo "$seq" | tr ',' '\\n' | sed -n "$((n+1))p" | grep . || echo "$seq" | tr ',' '\\n' | tail -1
""")
        self.write("gh", f"""#!/bin/sh
echo "$@" >> "{self.state}/gh.log"
echo "${{FAKE_MAIN_HEAD:-}}"
""")

    def write(self, name, text):
        p = self.bin / name
        p.write_text(text)
        p.chmod(0o755)

    def run(self, tag=NEW, script=SCRIPT, **extra):
        env = {"PATH": f"{self.bin}:/usr/bin:/bin", "FAKE_STATE": str(self.state), "HOME": self.tmp.name,
               "IMAGE_TAG": tag, "POLL_SECONDS": "0", "HEALTH_WAIT": "0", "HEALTH_RETRIES": "3",
               "DEADLINE_SECONDS": "5", "GITHUB_EVENT_NAME": "workflow_run"}
        env.update(extra)
        return subprocess.run(["bash", str(script)], env=env, capture_output=True, text=True)

    def calls(self):
        p = self.state / "calls.jsonl"
        return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []

    def ops(self):
        return [" ".join(c["argv"][:2]) for c in self.calls()]

    def curls(self):
        p = self.state / "curl.log"
        return p.read_text().split() if p.exists() else []

    def cleanup(self):
        self.tmp.cleanup()


class Deploy(unittest.TestCase):
    def make(self, **scenario):
        e = Env(**scenario)
        self.addCleanup(e.cleanup)
        return e

    # TC-38-04: đường bình thường
    def test_happy_path_order_and_exit_zero(self):
        e = self.make(describe_services=[service(), service(ARN_NEW, deployments=deployment(ARN_NEW, "IN_PROGRESS")),
                                         service(ARN_NEW, deployments=deployment(ARN_NEW, "COMPLETED"))])
        p = e.run()
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        ops = e.ops()
        order = ["ecs describe-services", "ecr batch-get-image", "ecs describe-task-definition",
                 "ecs register-task-definition", "ecs update-service", "ecs describe-services",
                 "elbv2 describe-load-balancers"]
        pos = -1
        for op in order:
            pos = ops.index(op, pos + 1)
        reg = next(c for c in e.calls() if c["argv"][1] == "register-task-definition")
        self.assertEqual(reg["input_json"]["containerDefinitions"][0]["image"], f"{REPO}:{NEW}")
        self.assertEqual([u.rsplit("/", 1)[1] for u in e.curls()[:2]], ["live", "ready"])
        upd = next(c for c in e.calls() if c["argv"][1] == "update-service")
        self.assertIn(ARN_NEW, upd["argv"])

    # TC-68-08: migration chạy sau khi đăng ký revision api và trước update-service
    def migrate_scenario(self, **extra):
        from test_migrate import M_NEW, migrate_td, stopped, TASK_ARN
        base = {"migrate_task_definition_response": migrate_td(f"{REPO}:{OLD}"), "register_arn_migrate": M_NEW,
                "run_task": {"tasks": [{"taskArn": TASK_ARN}], "failures": []}, "describe_tasks": [stopped(0)],
                "describe_services": [service(), service(ARN_NEW, deployments=deployment(ARN_NEW, "COMPLETED"))]}
        base.update(extra)
        return base

    def test_migration_runs_between_register_and_update_service(self):
        e = self.make(**self.migrate_scenario())
        p = e.run()
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        ops = e.ops()
        regs = [i for i, o in enumerate(ops) if o == "ecs register-task-definition"]
        self.assertEqual(len(regs), 3)  # api, migrate, rồi worker (BL-248)
        self.assertLess(regs[0], ops.index("ecs run-task"))
        self.assertLess(ops.index("ecs run-task"), ops.index("ecs update-service"))
        self.assertEqual(ops.count("ecs describe-services"), 6)  # api ×2 (migrate.sh dùng lại JSON service) + worker ×2 + verify worker ×1 (BL-188) + worker-graph ×1 (BL-460: chưa có service, bỏ qua)

    # TC-68-02 qua deploy: migration lỗi thì không update-service
    def test_failed_migration_stops_the_deploy(self):
        from test_migrate import stopped
        e = self.make(**self.migrate_scenario(describe_tasks=[stopped(1)], log_events=["boom"]))
        p = e.run()
        self.assertNotEqual(p.returncode, 0)
        self.assertNotIn("ecs update-service", e.ops())
        self.assertEqual(e.curls(), [])
        self.assertNotIn("boom", p.stdout + p.stderr)  # BL-110 c: log task không in ra log Actions
        self.assertNotIn("logs get-log-events", e.ops())

    def test_skip_paths_never_run_a_migration(self):
        for scenario in (
            {"error": {"op": "ecs describe-services", "code": "ClusterNotFoundException"}},
            {"describe_services": [service(desired=0)]},
            {"ecr_images": 0},
        ):
            e = self.make(**scenario)
            self.assertEqual(e.run().returncode, 0)
            self.assertNotIn("ecs run-task", e.ops())
        e = self.make()
        e.run(CHECK_MAIN_HEAD="1", GITHUB_REPOSITORY="o/r", FAKE_MAIN_HEAD="3" * 40)
        self.assertNotIn("ecs run-task", e.ops())

    # TC-38-05: không có runtime
    def test_missing_runtime_is_skipped(self):
        for scenario in (
            {"error": {"op": "ecs describe-services", "code": "ClusterNotFoundException"}},
            {"describe_services": [{"services": [], "failures": [{"arn": "x", "reason": "MISSING"}]}]},
            {"describe_services": [service(status="INACTIVE")]},
        ):
            e = self.make(**scenario)
            p = e.run()
            self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
            self.assertNotIn("ecs register-task-definition", e.ops())
            self.assertNotIn("ecs update-service", e.ops())
            self.assertIn("bỏ qua", p.stdout + p.stderr)

    def test_other_describe_error_fails(self):
        e = self.make(error={"op": "ecs describe-services", "code": "AccessDeniedException"})
        self.assertNotEqual(e.run().returncode, 0)

    # TC-38-06
    def test_desired_count_zero_warns_and_exits_zero(self):
        e = self.make(describe_services=[service(desired=0)])
        p = e.run()
        self.assertEqual(p.returncode, 0)
        self.assertIn("::warning::", p.stdout + p.stderr)
        self.assertNotIn("ecs register-task-definition", e.ops())
        self.assertEqual(e.curls(), [])

    # TC-38-07: batch-get-image luôn thoát 0, lỗi nằm trong failures
    def test_missing_image_workflow_run_warns(self):
        e = self.make(ecr_images=0)
        p = e.run()
        self.assertEqual(p.returncode, 0)
        self.assertIn("::warning::", p.stdout + p.stderr)
        self.assertNotIn("ecs register-task-definition", e.ops())

    def test_missing_image_workflow_dispatch_fails(self):
        e = self.make(ecr_images=0)
        p = e.run(GITHUB_EVENT_NAME="workflow_dispatch")
        self.assertNotEqual(p.returncode, 0)
        self.assertNotIn("ecs register-task-definition", e.ops())

    # TC-38-08: idempotent
    def test_latest_revision_already_has_image(self):
        e = self.make(task_definition_response=td_response(f"{REPO}:{NEW}"),
                      describe_services=[service(ARN_OLD), service(ARN_OLD),
                                         service(ARN_OLD, deployments=deployment(ARN_OLD, "COMPLETED"))])
        # revision ACTIVE mới nhất (ARN_OLD trong fixture) đã dùng NEW: không đăng ký lại
        p = e.run()
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        # không đăng ký lại dbs-api (DBS-68: dbs-migrate vẫn có thể đăng ký revision mới)
        regs = [c["input_json"]["family"] for c in e.calls() if c["argv"][1] == "register-task-definition"]
        self.assertNotIn("dbs-api", regs)
        self.assertEqual(len(e.curls()), 2)

    # TC-38-09: circuit breaker, FAILED, hết hạn
    def test_rollback_to_old_revision_is_red(self):
        e = self.make(describe_services=[service(), service(ARN_NEW, deployments=deployment(ARN_NEW, "IN_PROGRESS")),
                                         service(ARN_OLD, deployments=deployment(ARN_OLD, "COMPLETED"), events=["rolled back", "task failed"])])
        p = e.run()
        self.assertNotEqual(p.returncode, 0)
        self.assertEqual(e.curls(), [])
        self.assertIn("rolled back", p.stdout + p.stderr)

    def test_failed_rollout_is_red(self):
        e = self.make(describe_services=[service(), service(ARN_NEW, deployments=deployment(ARN_NEW, "FAILED"), events=["boom"])])
        p = e.run()
        self.assertNotEqual(p.returncode, 0)
        self.assertEqual(e.curls(), [])

    def test_deadline_is_red(self):
        e = self.make(describe_services=[service(), service(ARN_NEW, deployments=deployment(ARN_NEW, "IN_PROGRESS"), events=["still going"])])
        p = e.run(DEADLINE_SECONDS="1", POLL_SECONDS="1")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("still going", p.stdout + p.stderr)

    # TC-38-10: health
    def test_ready_stays_503_is_red(self):
        e = self.make(describe_services=[service(), service(ARN_NEW, deployments=deployment(ARN_NEW, "COMPLETED"))])
        self.assertNotEqual(e.run(FAKE_CURL_ready="503").returncode, 0)

    def test_ready_recovers_after_retry(self):
        e = self.make(describe_services=[service(), service(ARN_NEW, deployments=deployment(ARN_NEW, "COMPLETED"))])
        p = e.run(FAKE_CURL_ready="503,200")
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)

    # TC-38-11: tag xấu bị từ chối trước mọi lời gọi aws
    def test_bad_tags_rejected_before_aws(self):
        for bad in ("", "latest", "abc123", "G" * 40):
            e = self.make()
            p = e.run(tag=bad)
            self.assertNotEqual(p.returncode, 0)
            self.assertEqual(e.calls(), [])

    # TC-38-12: chỉ kiểm đầu main khi CHECK_MAIN_HEAD=1
    def test_stale_commit_is_skipped_when_checking_main_head(self):
        e = self.make()
        p = e.run(CHECK_MAIN_HEAD="1", GITHUB_REPOSITORY="Lawliet119/digital-banking-simulator", FAKE_MAIN_HEAD="3" * 40)
        self.assertEqual(p.returncode, 0)
        self.assertIn("commit mới hơn", p.stdout + p.stderr)
        self.assertNotIn("ecs register-task-definition", e.ops())

    def test_current_head_proceeds(self):
        e = self.make(describe_services=[service(), service(ARN_NEW, deployments=deployment(ARN_NEW, "COMPLETED"))])
        p = e.run(CHECK_MAIN_HEAD="1", GITHUB_REPOSITORY="Lawliet119/digital-banking-simulator", FAKE_MAIN_HEAD=NEW)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn("ecs register-task-definition", e.ops())

    def test_manual_run_never_calls_gh(self):
        e = self.make(describe_services=[service(), service(ARN_NEW, deployments=deployment(ARN_NEW, "COMPLETED"))])
        self.assertEqual(e.run().returncode, 0)
        self.assertFalse((e.state / "gh.log").exists())

    # TC-38-13: secrets của family mới nhất không bị đè
    def test_secrets_of_latest_family_revision_are_kept(self):
        e = self.make(task_definition_response=td_response(f"{REPO}:{OLD}", with_secrets=True),
                      describe_services=[service(), service(ARN_NEW, deployments=deployment(ARN_NEW, "COMPLETED"))])
        self.assertEqual(e.run().returncode, 0)
        reg = next(c for c in e.calls() if c["argv"][1] == "register-task-definition")
        self.assertIn("secrets", reg["input_json"]["containerDefinitions"][0])
        dt = next(c for c in e.calls() if c["argv"][1] == "describe-task-definition")
        self.assertIn("dbs-api", dt["argv"])  # family, không phải revision của service
        self.assertNotIn(ARN_OLD, dt["argv"])

    # ---- BL-248: lăn service worker cùng image ----
    @staticmethod
    def is_worker(c):
        return (not Deploy.is_graph(c)) and ("worker" in c["argv"] or "dbs-worker" in c["argv"] or (c["input_json"] or {}).get("family") == "dbs-worker"
                or any(a.startswith("arn:") and "task/dbs-dev/worker" in a for a in c["argv"]))  # describe-tasks (BL-188)

    @staticmethod
    def is_graph(c):
        return ("worker-graph" in c["argv"] or "dbs-worker-graph" in c["argv"] or (c["input_json"] or {}).get("family") == "dbs-worker-graph"
                or any(a.startswith("arn:") and "task/dbs-dev/worker-graph" in a for a in c["argv"]))

    def graph_calls(self, e, op=None):
        return [c for c in e.calls() if self.is_graph(c) and (op is None or c["argv"][1] == op)]

    def worker_calls(self, e, op=None):
        return [c for c in e.calls() if self.is_worker(c) and (op is None or c["argv"][1] == op)]

    @staticmethod
    def api_ready(**extra):
        base = {"describe_services": [service(), service(ARN_NEW, deployments=deployment(ARN_NEW, "COMPLETED"))]}
        base.update(extra)
        return base

    # TC-248-01: đường bình thường; thứ tự migrate → api → health api → worker
    def test_worker_is_rolled_after_api_health(self):
        e = self.make(**self.api_ready())
        p = e.run()
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        reg = self.worker_calls(e, "register-task-definition")[0]
        self.assertEqual(reg["input_json"]["family"], "dbs-worker")
        self.assertEqual(reg["input_json"]["containerDefinitions"][0]["image"], f"{REPO}:{NEW}")
        self.assertEqual(reg["input_json"]["containerDefinitions"][0]["stopTimeout"], 60)  # chỉ đổi image
        upd = self.worker_calls(e, "update-service")[0]
        self.assertIn(W_NEW, upd["argv"])
        self.assertIn("worker", upd["argv"])
        calls = [(c["argv"][1], self.is_worker(c)) for c in e.calls()]
        self.assertLess(calls.index(("update-service", False)), calls.index(("update-service", True)))
        self.assertLess(calls.index(("run-task", False)), calls.index(("update-service", True)))
        self.assertEqual(len(e.curls()), 2)

    # TC-248-02: desiredCount = 0: vẫn đăng ký + update-service, không chờ rollout
    def test_worker_desired_zero_updates_without_waiting(self):
        e = self.make(**self.api_ready(describe_services_worker=[worker_service(desired=0)]))
        p = e.run()
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(len(self.worker_calls(e, "register-task-definition")), 1)
        self.assertEqual(len(self.worker_calls(e, "update-service")), 1)
        self.assertEqual(len(self.worker_calls(e, "describe-services")), 1)  # chỉ lần đọc đầu, không poll
        self.assertIn("::warning::", p.stdout)

    # TC-248-03: chờ tới khi runningCount đủ (COMPLETED mà running chưa đủ vẫn chờ)
    def test_worker_waits_for_running_count(self):
        e = self.make(**self.api_ready(describe_services_worker=[
            worker_service(), worker_service(W_NEW, state="IN_PROGRESS", running=0),
            worker_service(W_NEW, state="COMPLETED", running=0), worker_service(W_NEW, state="COMPLETED", running=1)]))
        p = e.run()
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(len(self.worker_calls(e, "describe-services")), 5)  # 4 lần poll + 1 lần verify-worker-rollout.sh (BL-188)
        self.assertIn("runningCount 1/1", p.stdout)

    # TC-248-04: circuit breaker rollback / FAILED / hết hạn đều đỏ
    def test_worker_rollback_is_red(self):
        e = self.make(**self.api_ready(describe_services_worker=[
            worker_service(), worker_service(W_NEW, primary=W_OLD, events=["rolled back", "task failed"])]))
        p = e.run()
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("circuit breaker", p.stdout + p.stderr)
        self.assertIn("rolled back", p.stdout + p.stderr)

    def test_worker_failed_and_deadline_are_red(self):
        e = self.make(**self.api_ready(describe_services_worker=[worker_service(), worker_service(W_NEW, state="FAILED", events=["boom"])]))
        self.assertNotEqual(e.run().returncode, 0)
        e = self.make(**self.api_ready(describe_services_worker=[worker_service(), worker_service(W_NEW, state="IN_PROGRESS", running=0, events=["slow"])]))
        p = e.run(DEADLINE_SECONDS="1", POLL_SECONDS="1")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("slow", p.stdout + p.stderr)

    # TC-248-05: service worker không có / không ACTIVE: cảnh báo, api vẫn xanh
    def test_missing_worker_service_is_skipped_with_warning(self):
        for sc in ({"services": [], "failures": [{"arn": "x", "reason": "MISSING"}]}, worker_service(status="INACTIVE")):
            e = self.make(**self.api_ready(describe_services_worker=[sc]))
            p = e.run()
            self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
            self.assertIn("::warning::", p.stdout)
            self.assertEqual(self.worker_calls(e, "register-task-definition"), [])
            self.assertEqual(self.worker_calls(e, "update-service"), [])

    # TC-248-06: api hoặc health api lỗi thì worker không bị đụng (cùng ở bản cũ)
    def test_api_failure_never_touches_worker(self):
        e = self.make(describe_services=[service(), service(ARN_NEW, deployments=deployment(ARN_NEW, "FAILED"))])
        self.assertNotEqual(e.run().returncode, 0)
        self.assertEqual(self.worker_calls(e), [])
        e = self.make(**self.api_ready())
        self.assertNotEqual(e.run(FAKE_CURL_ready="503").returncode, 0)
        self.assertEqual(self.worker_calls(e), [])

    # TC-248-07: idempotent: revision mới nhất đã dùng image thì không đăng ký lại; service đã trỏ revision đó thì không update
    def test_worker_already_current_is_a_noop(self):
        e = self.make(**self.api_ready(worker_task_definition_response=worker_td_response(f"{REPO}:{NEW}"),
                                       describe_services_worker=[worker_service(W_OLD)]))
        p = e.run()
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(self.worker_calls(e, "register-task-definition"), [])
        self.assertEqual(self.worker_calls(e, "update-service"), [])

    # TC-248-08: DEPLOY_WORKER=0 tắt bước worker; family chưa có revision, lỗi quyền, sai tên container đều đỏ
    def test_worker_can_be_disabled(self):
        e = self.make(**self.api_ready())
        self.assertEqual(e.run(DEPLOY_WORKER="0").returncode, 0)
        self.assertEqual(self.worker_calls(e), [])

    def test_worker_errors_are_red(self):
        e = self.make(**self.api_ready(error={"op": "ecs describe-task-definition", "worker": True,
                                              "code": "ClientException", "message": "Unable to describe task definition."}))
        p = e.run()
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("terraform apply", p.stdout + p.stderr)
        for op in ("ecs update-service", "ecs describe-services"):
            e = self.make(**self.api_ready(error={"op": op, "worker": True, "code": "AccessDeniedException"}))
            self.assertNotEqual(e.run().returncode, 0, op)
        wrong = worker_td_response(f"{REPO}:{OLD}")
        wrong["taskDefinition"]["containerDefinitions"][0]["name"] = "other"
        e = self.make(**self.api_ready(worker_task_definition_response=wrong))
        p = e.run()
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("container worker", p.stdout + p.stderr)

    # TC-248-09: các đường bỏ qua của api không chạm worker
    def test_skip_paths_never_touch_worker(self):
        for scenario in ({"error": {"op": "ecs describe-services", "code": "ClusterNotFoundException"}},
                         {"describe_services": [service(desired=0)]}, {"ecr_images": 0}):
            e = self.make(**scenario)
            self.assertEqual(e.run().returncode, 0)
            self.assertEqual(self.worker_calls(e), [])

    # ---- BL-188: deploy chỉ xong khi không còn task worker revision cũ ----
    @staticmethod
    def stale_task_scenario(statuses, **extra):
        old = "arn:aws:ecs:ap-southeast-1:123456789012:task/dbs-dev/worker%032d" % 2
        new = "arn:aws:ecs:ap-southeast-1:123456789012:task/dbs-dev/worker%032d" % 1

        def snap(status):
            return {"tasks": [{"taskArn": new, "lastStatus": "RUNNING", "taskDefinitionArn": W_NEW},
                              {"taskArn": old, "lastStatus": status, "taskDefinitionArn": W_OLD}], "failures": []}
        base = Deploy.api_ready(list_tasks_worker={"RUNNING": [[new]], "STOPPED": [[old]]},
                                describe_tasks_worker=[snap(s) for s in statuses])
        base.update(extra)
        return base

    # TC-188-15: rollout COMPLETED nhưng task cũ còn STOPPING thì deploy.sh chờ tới khi nó STOPPED rồi mới xanh
    def test_deploy_waits_for_old_worker_task_to_stop(self):
        e = self.make(**self.stale_task_scenario(["STOPPING", "STOPPING", "STOPPED"]))
        p = e.run()
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertEqual(len(self.worker_calls(e, "describe-tasks")), 3)
        self.assertIn("Chờ worker cũ dừng hẳn", p.stdout)
        self.assertIn("có thể bật phiên bản luật mới", p.stdout)
        calls = [(c["argv"][1], self.is_worker(c)) for c in e.calls()]
        self.assertLess(calls.index(("update-service", True)), calls.index(("describe-tasks", True)))

    # TC-188-16: task worker cũ không dừng: deploy đỏ, không in dòng "có thể bật phiên bản luật mới"
    def test_deploy_is_red_while_old_worker_task_runs(self):
        e = self.make(**self.stale_task_scenario(["RUNNING"]))
        p = e.run(VERIFY_DEADLINE_SECONDS="1", POLL_SECONDS="1")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("vẫn ở dbs-worker:2", p.stdout + p.stderr)
        self.assertNotIn("có thể bật phiên bản luật mới", p.stdout)

    # TC-188-17: deployment cũ còn trong `deployments` cũng làm deploy đỏ
    def test_deploy_is_red_while_old_worker_deployment_remains(self):
        leftover = worker_service(W_NEW)
        leftover["services"][0]["deployments"].append({"status": "ACTIVE", "taskDefinition": W_OLD, "rolloutState": "COMPLETED",
                                                       "desiredCount": 1, "runningCount": 1})
        e = self.make(**self.api_ready(describe_services_worker=[worker_service(), leftover]))
        p = e.run(VERIFY_DEADLINE_SECONDS="1", POLL_SECONDS="1")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("còn deployment ACTIVE", p.stdout + p.stderr)

    # TC-188-18: worker desiredCount = 0 không chạy bước kiểm (không có task để chờ); DEPLOY_WORKER=0 cũng không
    def test_no_verification_without_worker_tasks(self):
        e = self.make(**self.api_ready(describe_services_worker=[worker_service(desired=0)]))
        self.assertEqual(e.run().returncode, 0)
        self.assertEqual(self.worker_calls(e, "list-tasks"), [])
        e = self.make(**self.api_ready())
        self.assertEqual(e.run(DEPLOY_WORKER="0").returncode, 0)
        self.assertEqual(self.worker_calls(e, "list-tasks"), [])


class DeployWorkerGraph(Deploy):
    """BL-460: service worker-graph (job graph và Neo4j) được lăn sau worker, cùng hàm và cùng bước kiểm."""

    @staticmethod
    def with_graph(**extra):
        base = Deploy.api_ready(describe_services_worker_graph=[graph_service(), graph_service(G_NEW)],
                                worker_graph_task_definition_response=graph_td_response(f"{REPO}:{OLD}"),
                                register_arn_worker_graph=G_NEW)
        base.update(extra)
        return base

    # TC-460-13: thứ tự api → worker → worker-graph; chỉ đổi image của container worker, Neo4j giữ nguyên
    def test_graph_is_rolled_after_worker(self):
        e = self.make(**self.with_graph())
        p = e.run()
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        reg = self.graph_calls(e, "register-task-definition")[0]
        self.assertEqual(reg["input_json"]["family"], "dbs-worker-graph")
        containers = {c["name"]: c for c in reg["input_json"]["containerDefinitions"]}
        self.assertEqual(containers["worker"]["image"], f"{REPO}:{NEW}")
        self.assertEqual(containers["neo4j"]["image"], "public.ecr.aws/docker/library/neo4j:5.26.0-community")
        upd = self.graph_calls(e, "update-service")[0]
        self.assertIn(G_NEW, upd["argv"])
        kinds = [("graph" if self.is_graph(c) else "worker" if self.is_worker(c) else "api", c["argv"][1]) for c in e.calls()]
        self.assertLess(kinds.index(("worker", "update-service")), kinds.index(("graph", "update-service")))
        self.assertIn("Worker: chỉ còn " + W_NEW, p.stdout)
        self.assertIn("Worker: chỉ còn " + G_NEW, p.stdout)

    # TC-460-14: stack không bật graph (chưa có service) chỉ cảnh báo, worker và api vẫn xanh
    def test_missing_graph_service_is_skipped_with_warning(self):
        e = self.make(**self.api_ready())
        p = e.run()
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.assertIn("Service worker-graph không có hoặc không ACTIVE", p.stdout)
        self.assertEqual(self.graph_calls(e, "register-task-definition"), [])
        self.assertEqual(self.graph_calls(e, "update-service"), [])

    # TC-460-15: worker-graph quay về revision cũ (circuit breaker) làm deploy đỏ, và bước worker vẫn đã xong
    def test_graph_rollback_is_red(self):
        e = self.make(**self.with_graph(describe_services_worker_graph=[
            graph_service(), graph_service(G_NEW, primary=G_OLD, events=["rolled back"])]))
        p = e.run()
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("worker-graph", p.stdout + p.stderr)
        self.assertIn("circuit breaker", p.stdout + p.stderr)

    # TC-460-16: task worker-graph cũ còn chạy thì deploy đỏ (chấm lại theo mốc đọc bộ luật, như worker, BL-188)
    def test_graph_old_task_still_running_is_red(self):
        old = "arn:aws:ecs:ap-southeast-1:123456789012:task/dbs-dev/worker-graph%032d" % 2
        new = "arn:aws:ecs:ap-southeast-1:123456789012:task/dbs-dev/worker-graph%032d" % 1
        snap = {"tasks": [{"taskArn": new, "lastStatus": "RUNNING", "taskDefinitionArn": G_NEW},
                          {"taskArn": old, "lastStatus": "RUNNING", "taskDefinitionArn": G_OLD}], "failures": []}
        e = self.make(**self.with_graph(list_tasks_worker_graph={"RUNNING": [[new]], "STOPPED": [[old]]},
                                        describe_tasks_worker_graph=[snap]))
        p = e.run(VERIFY_DEADLINE_SECONDS="1", POLL_SECONDS="1")
        self.assertNotEqual(p.returncode, 0)
        self.assertIn("vẫn ở dbs-worker-graph:5", p.stdout + p.stderr)

    # TC-460-17: DEPLOY_WORKER_GRAPH=0 chỉ bỏ worker-graph; DEPLOY_WORKER=0 bỏ cả hai
    def test_graph_can_be_disabled(self):
        e = self.make(**self.with_graph())
        self.assertEqual(e.run(DEPLOY_WORKER_GRAPH="0").returncode, 0)
        self.assertEqual(self.graph_calls(e), [])
        self.assertNotEqual(self.worker_calls(e), [])
        e = self.make(**self.with_graph())
        self.assertEqual(e.run(DEPLOY_WORKER="0").returncode, 0)
        self.assertEqual(self.graph_calls(e), [])
        self.assertEqual(self.worker_calls(e), [])

    # TC-460-18: api hoặc worker lỗi thì không đụng worker-graph (cùng ở bản cũ)
    def test_graph_untouched_when_worker_fails(self):
        e = self.make(**self.with_graph(describe_services_worker=[worker_service(), worker_service(W_NEW, state="FAILED", events=["boom"])]))
        self.assertNotEqual(e.run().returncode, 0)
        self.assertEqual(self.graph_calls(e, "update-service"), [])


# Kế thừa Deploy sẽ chạy lại mọi test của nó; chỉ giữ các test của lớp con.
for _name in [n for n in dir(Deploy) if n.startswith("test_")]:
    setattr(DeployWorkerGraph, _name, None)


if __name__ == "__main__":
    unittest.main(verbosity=2)
