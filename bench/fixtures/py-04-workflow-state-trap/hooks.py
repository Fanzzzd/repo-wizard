from typing import Callable
from store import Job


class Hooks:
    def __init__(self):
        self._callbacks = []

    def register(self, callback: Callable[[Job], None]):
        self._callbacks.append(callback)

    def notify(self, job):
        for callback in self._callbacks:
            callback(job)
