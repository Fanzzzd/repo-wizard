from dataclasses import dataclass, field


@dataclass(frozen=True)
class Audit:
    job_id: str
    event: str
    actor: str
    before: str
    after: str
    version: int


@dataclass
class Job:
    job_id: str
    state: str = "draft"
    version: int = 0
    metadata: dict = field(default_factory=dict)
    history: list = field(default_factory=list)


class Store:
    def __init__(self):
        self.jobs = {}

    def create(self, job_id):
        if job_id in self.jobs:
            raise ValueError("duplicate")
        self.jobs[job_id] = Job(job_id)
        return self.jobs[job_id]

    def get(self, job_id):
        return self.jobs[job_id]
