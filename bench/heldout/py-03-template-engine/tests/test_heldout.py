import unittest
from engine import render


class Pipes(unittest.TestCase):
    def test_chain(self):
        data = {"a": {"name": "  Zoe  "}, "n": 0, "b": False, "empty": ""}
        self.assertEqual(render("Hi {{a.name|trim|upper}}: {{ a.name | lower }}", data),
                         "Hi ZOE:   zoe  ")
        self.assertEqual(render("{{n|default('N')}}/{{b|default('Y')}}/{{empty|default('E')}}", data),
                         "0/False/")
        self.assertEqual(data["a"]["name"], "  Zoe  ")

    def test_unset(self):
        self.assertEqual(render("""{{ user.name | trim | default(" a|b, (c) ") | upper | trim }}""", {}),
                         "A|B, (C)")
        self.assertEqual(render("{{a|trim|default('x')|default('y')}}", {"a": None}), "x")
        self.assertEqual(render("{{a|upper}}/{{b|lower}}", {"b": None}), "/")
        self.assertEqual(render("{{a.real|default('absent')}}", {"a": 3}), "absent")

    def test_malformed(self):
        for expr in ["", " | trim", "a|", "a||upper", "a|unknown", "a|trim(1)",
                     "a|default()", "a|default(a)", "a|default('a','b')",
                     "a|default('bad)", "a|default(str(1))"]:
            with self.subTest(expr=expr), self.assertRaises(ValueError):
                render("{{" + expr + "}}", {})
        with self.assertRaises(ValueError):
            render("{{a|lower", {})
