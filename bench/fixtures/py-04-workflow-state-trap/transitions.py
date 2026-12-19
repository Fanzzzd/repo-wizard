DESTINATIONS = {
    "submit": "review",
    "reject": "draft",
    "approve": "approved",
    "publish": "published",
}


def destination(job, event, actor):
    if event not in DESTINATIONS:
        raise ValueError(event)
    return DESTINATIONS[event]
