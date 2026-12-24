from collections.abc import Mapping


def lookup(data, path):
    value = data
    for part in path.split("."):
        if not isinstance(value, Mapping) or part not in value:
            return ""
        value = value[part]
    return value
