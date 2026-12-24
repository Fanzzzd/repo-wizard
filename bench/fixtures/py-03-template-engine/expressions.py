from dataclasses import dataclass
from lexer import tokenize


@dataclass(frozen=True)
class Text:
    content: str


@dataclass(frozen=True)
class Variable:
    path: str


def compile_template(source):
    for expression, value in tokenize(source):
        if expression:
            yield Variable(value)
        else:
            yield Text(value)
