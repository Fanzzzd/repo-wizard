import unittest
from copy import deepcopy
from store import Store, Audit
from hooks import Hooks
from engine import Engine


class Workflow(unittest.TestCase):
    def setUp(self):
        self.store = Store()
        self.hooks = Hooks()
        self.engine = Engine(self.store, self.hooks)
        self.job = self.store.create("a")
        self.store.create("b")

    def apply(self, event, actor="alice"):
        return self.engine.apply("a", event, actor)

    def test_edges_and_guards(self):
        seen = []
        self.hooks.register(lambda job: seen.append(job.state))
        for event in ["approve", "publish", "reject", "unknown"]:
            with self.assertRaises(ValueError):
                self.apply(event)
        with self.assertRaises(ValueError):
            self.apply("submit", "  ")
        with self.assertRaises(KeyError):
            self.engine.apply("absent", "submit", "bob")
        self.apply("submit")
        with self.assertRaises(PermissionError):
            self.apply("approve")
        self.apply("reject", "bob")
        self.apply("submit", "bob")
        self.engine.apply("b", "submit", "alice")
        with self.assertRaises(PermissionError):
            self.apply("approve", "bob")
        self.apply("approve")
        self.apply("publish")
        for event in ["submit", "approve", "reject", "publish"]:
            with self.assertRaises(ValueError):
                self.apply(event)
        self.assertEqual(seen, ["review", "draft", "review", "review", "approved", "published"])
        self.assertEqual(self.job.version, 5)
        self.assertEqual([a.version for a in self.job.history], [1, 2, 3, 4, 5])
        self.assertEqual(self.job.history[-1], Audit("a", "publish", "alice", "approved", "published", 5))

    def test_rollback(self):
        self.apply("submit")
        self.job.metadata["tags"] = ["before"]
        snapshot = deepcopy(self.job)
        seen = []
        error = RuntimeError("offline")

        def first(job):
            self.assertIs(job, self.store.get("a"))
            seen.append((job.state, job.version, list(job.history)))
            job.metadata["tags"].append("after")

        def second(job):
            if len(seen) == 1:
                job.history.clear()
                raise error

        self.hooks.register(first)
        self.hooks.register(second)
        self.hooks.register(lambda job: job.metadata.update(done=True))
        with self.assertRaises(RuntimeError) as raised:
            self.apply("approve", "bob")
        self.assertIs(raised.exception, error)
        self.assertIs(self.store.get("a"), self.job)
        self.assertEqual(self.job, snapshot)
        self.apply("approve", "bob")
        expected = snapshot.history + [Audit("a", "approve", "bob", "review", "approved", 2)]
        self.assertEqual(seen, [("approved", 2, expected)] * 2)
        self.assertEqual(self.job.history, expected)
        self.assertEqual(self.job.metadata, {"tags": ["before", "after"], "done": True})

    def test_repeated_events_and_wrong_source_states(self):
        callbacks = []
        self.hooks.register(lambda job: callbacks.append(job.version))
        for event, actor, forbidden in [
            ("submit", "alice", ("publish", "submit")),
            ("approve", "bob", ("reject", "approve", "submit")),
            ("publish", "alice", ("reject", "approve", "submit", "publish")),
        ]:
            self.apply(event, actor)
            checkpoint = deepcopy(self.job)
            for invalid in forbidden:
                with self.assertRaises(ValueError):
                    self.apply(invalid, "eve")
                self.assertEqual(self.job, checkpoint)
        self.assertEqual(callbacks, [1, 2, 3])
