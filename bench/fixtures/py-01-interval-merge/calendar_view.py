from intervals import merge, intersect, subtract


def occupied(room, appointments):
    return merge(a.bounds() for a in appointments if a.room == room)


def available(room, appointments, opening_hours, requested):
    hours = intersect(opening_hours, [requested])
    return subtract(hours, occupied(room, appointments))


def suggest(room, appointments, opening_hours, requested, minutes):
    if minutes <= 0:
        raise ValueError("minutes")
    for start, end in available(room, appointments, opening_hours, requested):
        if end - start >= minutes:
            return start, start + minutes
    return None
