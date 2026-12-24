from store import Store, Audit
from hooks import Hooks
from transitions import destination


class Engine:
    def __init__(self, store: Store, hooks: Hooks):
        self.store = store
        self.hooks = hooks

    def apply(self, job_id, event, actor):
        job = self.store.get(job_id)
        before = job.state
        job.state = destination(job, event, actor)
        job.version += 1
        self.hooks.notify(job)
        job.history.append(Audit(job_id, event, actor, before, job.state, job.version))
        return job
