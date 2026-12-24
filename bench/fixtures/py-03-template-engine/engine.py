from context import lookup
from expressions import Text, compile_template


def render(template, data):
    output = []
    for node in compile_template(template):
        if isinstance(node, Text):
            output.append(node.content)
        else:
            value = lookup(data, node.path)
            output.append("" if value is None else str(value))
    return "".join(output)
