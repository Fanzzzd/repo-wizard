"""Split a template into literal text and expressions."""


def tokenize(source):
    cursor = 0
    while cursor < len(source):
        start = source.find("{{", cursor)
        if start < 0:
            yield False, source[cursor:]
            break
        if start > cursor:
            yield False, source[cursor:start]
        end = source.find("}}", start + 2)
        if end < 0:
            raise ValueError("missing closing delimiter")
        yield True, source[start + 2:end].strip()
        cursor = end + 2
